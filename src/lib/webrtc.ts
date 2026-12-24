/**
 * WebRTC peer-to-peer file sharing module.
 *
 * There is no signaling server: the sender copies an invite code to the
 * receiver, who sends a reply code back. Each code holds the full session
 * description, network candidates included.
 */

import type { ConnectionState, TransferProgress } from '../types';

const CHUNK_SIZE = 64 * 1024; // largest message size every browser accepts
const READ_SIZE = 4 * 1024 * 1024; // how much of the file to load at a time
const MAX_BUFFERED = 8 * 1024 * 1024; // pause sending above this; browsers fail at 16 MB
const ICE_GATHERING_TIMEOUT_MS = 5000;
const RTC_CONFIG: RTCConfiguration = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
};

const IDLE_PROGRESS: TransferProgress = { bytes: 0, total: 0, speed: 0, eta: 0, state: 'idle' };

/** Packs a session description into one line that survives chat apps and email. */
export function encodeSignal(description: { type: string; sdp?: string }): string {
  return btoa(JSON.stringify({ type: description.type, sdp: description.sdp ?? '' }));
}

export function decodeSignal(code: string, expected: 'offer' | 'answer'): RTCSessionDescriptionInit {
  let parsed: { type?: unknown; sdp?: unknown };
  try {
    parsed = JSON.parse(atob(code.replace(/\s+/g, '')));
  } catch {
    throw new Error('That code is incomplete or damaged. Copy the whole code and paste it again.');
  }
  if (typeof parsed?.sdp !== 'string' || (parsed.type !== 'offer' && parsed.type !== 'answer')) {
    throw new Error('That is not a sharing code.');
  }
  if (parsed.type !== expected) {
    throw new Error(
      expected === 'offer'
        ? 'That is a reply code. Paste the invite code from the sender here.'
        : 'That is an invite code. Paste the reply code from the receiver here.'
    );
  }
  return { type: parsed.type, sdp: parsed.sdp };
}

/** One peer connection that sends or receives one file. */
export class WebRTCShare {
  private pc: RTCPeerConnection | null = null;
  private dataChannel: RTCDataChannel | null = null;
  private state: ConnectionState = 'idle';
  private progress: TransferProgress = { ...IDLE_PROGRESS };

  private incoming: { name: string; size: number; type: string } | null = null;
  private receivedChunks: ArrayBuffer[] = [];
  private receivedBytes = 0;
  private receivedFile: File | null = null;
  private transferStartTime = 0;

  /** Settles the send in progress: called on acknowledgement or failure. */
  private settleSend: ((error?: Error) => void) | null = null;

  /** @param onChange called whenever state or progress changes */
  constructor(private onChange: () => void = () => {}) {}

  getState(): ConnectionState {
    return this.state;
  }

  isConnected(): boolean {
    return this.state === 'connected';
  }

  getTransferProgress(): TransferProgress {
    return { ...this.progress };
  }

  /** The received file, once the transfer is complete. */
  getReceivedFile(): File | null {
    return this.receivedFile;
  }

  /**
   * Sender, step 1. State: idle -> creating-offer -> waiting-answer
   * @returns the invite code for the receiver
   */
  async createOffer(): Promise<string> {
    const pc = this.openPeer();
    this.setState('creating-offer');
    this.attachDataChannel(pc.createDataChannel('filetransfer'));
    await pc.setLocalDescription(await pc.createOffer());
    const code = await this.finishDescription(pc);
    this.setState('waiting-answer');
    return code;
  }

  /**
   * Receiver. State: idle -> connecting
   * @param code the sender's invite code
   * @returns the reply code for the sender
   */
  async receiveOffer(code: string): Promise<string> {
    const offer = decodeSignal(code, 'offer');
    const pc = this.openPeer();
    pc.ondatachannel = (event) => this.attachDataChannel(event.channel);
    await pc.setRemoteDescription(offer);
    await pc.setLocalDescription(await pc.createAnswer());
    const reply = await this.finishDescription(pc);
    if (this.state === 'idle') this.setState('connecting');
    return reply;
  }

  /**
   * Sender, step 2. State: waiting-answer -> connecting
   * @param code the receiver's reply code
   */
  async acceptAnswer(code: string): Promise<void> {
    if (!this.pc) throw new Error('Create an invite code first.');
    await this.pc.setRemoteDescription(decodeSignal(code, 'answer'));
    if (this.state === 'waiting-answer') this.setState('connecting');
  }

  /**
   * Sends a file as a JSON header followed by binary chunks. Resolves once the
   * receiver confirms it has every byte.
   */
  async sendFile(file: File): Promise<void> {
    const channel = this.dataChannel;
    if (this.state !== 'connected' || !channel) throw new Error('not connected');

    const settled = new Promise<void>((resolve, reject) => {
      this.settleSend = (error) => {
        this.settleSend = null;
        if (error) reject(error);
        else resolve();
      };
    });
    settled.catch(() => {}); // may fail while we are still sending, below

    this.startProgress(file.size);
    channel.send(
      JSON.stringify({ type: 'file-header', name: file.name, size: file.size, mimeType: file.type })
    );

    for (let offset = 0; offset < file.size && this.settleSend; offset += READ_SIZE) {
      const block = await file.slice(offset, offset + READ_SIZE).arrayBuffer();
      for (let at = 0; at < block.byteLength; at += CHUNK_SIZE) {
        if (channel.bufferedAmount > MAX_BUFFERED) await this.waitForDrain(channel, settled);
        if (!this.settleSend) return settled;
        channel.send(block.slice(at, at + CHUNK_SIZE));
        this.updateProgress(offset + Math.min(at + CHUNK_SIZE, block.byteLength) - channel.bufferedAmount);
      }
    }

    await settled;
    this.updateProgress(file.size);
    this.setState('complete');
  }

  /** Closes the connection and resets. Safe to call more than once. */
  cleanup(): void {
    this.closePeer();
    this.receivedFile = null;
    this.progress = { ...IDLE_PROGRESS };
    this.setState('idle');
  }

  // ---------------------------------------------------------------------------

  private setState(state: ConnectionState) {
    this.state = state;
    this.progress.state = state;
    this.onChange();
  }

  private fail(message: string) {
    if (this.state === 'idle' || this.state === 'complete' || this.state === 'error') return;
    this.progress.error = message;
    this.setState('error');
    this.settleSend?.(new Error(message));
  }

  private openPeer(): RTCPeerConnection {
    this.closePeer();
    const pc = new RTCPeerConnection(RTC_CONFIG);
    this.pc = pc;
    pc.addEventListener('connectionstatechange', () => {
      if (this.pc !== pc || pc.connectionState !== 'failed') return;
      // The receiver starts looking for the sender as soon as the reply code
      // exists, and gives up before a person has had time to deliver it. The
      // connection still comes up once the sender answers, so keep waiting.
      if (this.state === 'connecting' && !this.dataChannel) return;
      this.fail('Could not connect. A firewall or strict network may be blocking direct connections.');
    });
    return pc;
  }

  private closePeer() {
    this.settleSend?.(new Error('Transfer cancelled'));
    if (this.dataChannel) {
      this.dataChannel.onopen = null;
      this.dataChannel.onmessage = null;
      this.dataChannel.onclose = null;
      this.dataChannel.close();
      this.dataChannel = null;
    }
    this.pc?.close();
    this.pc = null;
    this.incoming = null;
    this.receivedChunks = [];
    this.receivedBytes = 0;
  }

  /** Waits for network candidates, which must be part of the copied code. */
  private async finishDescription(pc: RTCPeerConnection): Promise<string> {
    if (pc.iceGatheringState !== 'complete') {
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(resolve, ICE_GATHERING_TIMEOUT_MS);
        pc.addEventListener('icegatheringstatechange', () => {
          if (pc.iceGatheringState !== 'complete') return;
          clearTimeout(timeout);
          resolve();
        });
      });
    }
    if (this.pc !== pc || !pc.localDescription) throw new Error('Connection cancelled');
    return encodeSignal(pc.localDescription);
  }

  private attachDataChannel(channel: RTCDataChannel) {
    this.dataChannel = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = MAX_BUFFERED / 4;
    channel.onopen = () => this.setState('connected');
    channel.onmessage = (event) => this.handleMessage(event.data);
    channel.onclose = () => this.fail('The other side disconnected before the transfer finished.');
  }

  private async waitForDrain(channel: RTCDataChannel, settled: Promise<void>): Promise<void> {
    const drained = new Promise<void>((resolve) =>
      channel.addEventListener('bufferedamountlow', () => resolve(), { once: true })
    );
    await Promise.race([drained, settled]);
  }

  private startProgress(total: number) {
    this.transferStartTime = Date.now();
    this.progress = { ...IDLE_PROGRESS, total };
    this.setState('receiving');
  }

  private updateProgress(bytes: number) {
    const elapsed = (Date.now() - this.transferStartTime) / 1000;
    const speed = elapsed > 0 ? Math.round(bytes / elapsed) : 0;
    this.progress.bytes = Math.max(0, bytes);
    this.progress.speed = Math.max(0, speed);
    this.progress.eta = speed > 0 ? Math.round((this.progress.total - bytes) / speed) : 0;
    this.onChange();
  }

  private handleMessage(data: unknown) {
    if (typeof data === 'string') {
      let message: { type?: string; name?: string; size?: number; mimeType?: string };
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (message.type === 'file-received') {
        this.settleSend?.();
      } else if (message.type === 'file-header') {
        this.incoming = {
          name: message.name || 'video.mp4',
          size: message.size ?? 0,
          type: message.mimeType ?? '',
        };
        this.receivedChunks = [];
        this.receivedBytes = 0;
        this.startProgress(this.incoming.size);
        this.finishReceivingIfDone();
      }
    } else if (data instanceof ArrayBuffer && this.incoming) {
      this.receivedChunks.push(data);
      this.receivedBytes += data.byteLength;
      this.updateProgress(this.receivedBytes);
      this.finishReceivingIfDone();
    }
  }

  private finishReceivingIfDone() {
    if (!this.incoming || this.receivedBytes < this.incoming.size) return;
    this.receivedFile = new File(this.receivedChunks, this.incoming.name, { type: this.incoming.type });
    this.incoming = null;
    this.receivedChunks = [];
    this.dataChannel?.send(JSON.stringify({ type: 'file-received' }));
    this.setState('complete');
  }
}
