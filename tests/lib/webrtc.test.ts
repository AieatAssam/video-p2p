// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { WebRTCShare, decodeSignal, encodeSignal } from '../../src/lib/webrtc';

/** Minimal in-memory data channel; `link` joins two of them. */
class FakeChannel extends EventTarget {
  binaryType = 'arraybuffer';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  peer: FakeChannel | null = null;
  sent: unknown[] = [];
  send(data: unknown) {
    this.sent.push(data);
    queueMicrotask(() => this.peer?.onmessage?.({ data }));
  }
  close() {
    queueMicrotask(() => this.peer?.onclose?.());
  }
}

class FakePeer extends EventTarget {
  static all: FakePeer[] = [];
  iceGatheringState = 'new';
  connectionState = 'new';
  localDescription: { type: string; sdp: string } | null = null;
  ondatachannel: ((event: { channel: FakeChannel }) => void) | null = null;
  channel: FakeChannel | null = null;
  remote: unknown = null;
  close = vi.fn();
  constructor() {
    super();
    FakePeer.all.push(this);
  }
  createDataChannel() {
    return (this.channel = new FakeChannel());
  }
  async createOffer() {
    return { type: 'offer', sdp: 'offer without candidates' };
  }
  async createAnswer() {
    return { type: 'answer', sdp: 'answer without candidates' };
  }
  async setLocalDescription(description: { type: string; sdp: string }) {
    this.localDescription = description;
    setTimeout(() => {
      this.localDescription = { type: description.type, sdp: 'a=candidate:1' };
      this.iceGatheringState = 'complete';
      this.dispatchEvent(new Event('icegatheringstatechange'));
    });
  }
  async setRemoteDescription(description: unknown) {
    this.remote = description;
  }
  fail() {
    this.connectionState = 'failed';
    this.dispatchEvent(new Event('connectionstatechange'));
  }
}

vi.stubGlobal('RTCPeerConnection', FakePeer);

async function connect() {
  const sender = new WebRTCShare();
  const receiver = new WebRTCShare();
  await sender.acceptAnswer(await receiver.receiveOffer(await sender.createOffer()));
  const [senderPeer, receiverPeer] = FakePeer.all;
  const far = new FakeChannel();
  const near = senderPeer.channel!;
  near.peer = far;
  far.peer = near;
  receiverPeer.ondatachannel!({ channel: far });
  near.onopen!();
  far.onopen!();
  return { sender, receiver, near, far, senderPeer, receiverPeer };
}

describe('WebRTCShare', () => {
  beforeEach(() => {
    FakePeer.all = [];
  });

  it('opens no connection until it is used', () => {
    const share = new WebRTCShare();
    expect(share.getState()).toBe('idle');
    expect(share.isConnected()).toBe(false);
    expect(FakePeer.all).toHaveLength(0);
  });

  it('puts network candidates in both codes', async () => {
    const offer = await new WebRTCShare().createOffer();
    const answer = await new WebRTCShare().receiveOffer(offer);
    expect(decodeSignal(offer, 'offer').sdp).toContain('candidate');
    expect(decodeSignal(answer, 'answer').sdp).toContain('candidate');
  });

  it('accepts codes that were wrapped or padded with whitespace', () => {
    const code = encodeSignal({ type: 'offer', sdp: 'v=0\r\n' });
    expect(decodeSignal(`\n ${code.slice(0, 9)}\n${code.slice(9)} \n`, 'offer').sdp).toBe('v=0\r\n');
  });

  it('explains a damaged or swapped code', () => {
    expect(() => decodeSignal('not a code', 'offer')).toThrow(/incomplete or damaged/);
    expect(() => decodeSignal(encodeSignal({ type: 'offer', sdp: '' }), 'answer')).toThrow(/invite code/);
    expect(() => decodeSignal(encodeSignal({ type: 'answer', sdp: '' }), 'offer')).toThrow(/reply code/);
  });

  it('delivers the file intact, with its name and type', async () => {
    const { sender, receiver } = await connect();
    const bytes = Uint8Array.from({ length: 200_000 }, (_, i) => (i * 7) % 256);
    await sender.sendFile(new File([bytes], 'clip.mp4', { type: 'video/mp4' }));

    const received = receiver.getReceivedFile()!;
    expect(received.name).toBe('clip.mp4');
    expect(received.type).toBe('video/mp4');
    const got = new Uint8Array(await received.arrayBuffer());
    expect(got.length).toBe(bytes.length);
    expect(got.every((byte, i) => byte === bytes[i])).toBe(true);
    expect(sender.getState()).toBe('complete');
    expect(receiver.getState()).toBe('complete');
  });

  it('pauses while the send buffer is full', async () => {
    const { sender, near } = await connect();
    near.bufferedAmount = 9 * 1024 * 1024;
    const sending = sender.sendFile(new File([new Uint8Array(1000)], 'clip.mp4'));
    await new Promise((r) => setTimeout(r, 20));
    expect(near.sent).toHaveLength(1); // only the header
    near.bufferedAmount = 0;
    near.dispatchEvent(new Event('bufferedamountlow'));
    await sending;
    expect(near.sent).toHaveLength(2);
  });

  it('refuses to send before connecting', async () => {
    await expect(new WebRTCShare().sendFile(new File(['x'], 'a.mp4'))).rejects.toThrow('not connected');
  });

  it('fails the send when the other side leaves before confirming', async () => {
    const { sender, receiver, near } = await connect();
    near.bufferedAmount = 9 * 1024 * 1024;
    const sending = sender.sendFile(new File([new Uint8Array(1000)], 'clip.mp4'));
    receiver.cleanup();
    await expect(sending).rejects.toThrow(/disconnected/);
    expect(sender.getState()).toBe('error');
  });

  it('keeps a finished transfer when the other side closes', async () => {
    const { sender, receiver } = await connect();
    await sender.sendFile(new File(['data'], 'clip.mp4'));
    sender.cleanup();
    await new Promise((r) => setTimeout(r));
    expect(receiver.getState()).toBe('complete');
    expect(receiver.getReceivedFile()?.size).toBe(4);
  });

  it('keeps the receiver waiting while the reply code is on its way', async () => {
    const sender = new WebRTCShare();
    const receiver = new WebRTCShare();
    await receiver.receiveOffer(await sender.createOffer());
    FakePeer.all[1].fail();
    expect(receiver.getState()).toBe('connecting');
  });

  it('closes its connection on cleanup, and only once', async () => {
    const share = new WebRTCShare();
    await share.createOffer();
    share.cleanup();
    share.cleanup();
    expect(FakePeer.all[0].close).toHaveBeenCalledTimes(1);
    expect(share.getState()).toBe('idle');
  });
});
