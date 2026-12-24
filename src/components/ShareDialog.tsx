import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { WebRTCShare } from '@/lib/webrtc';
import { downloadBlob, formatBytes } from '@/lib/utils';
import { AlertCircle, Check, Copy, Download, FileVideo, Link2, Loader2, Wifi } from 'lucide-react';
import type { ConnectionState, TransferProgress } from '@/types';

export interface ShareSource {
  /** What will be sent, e.g. "clip.mp4 (12 MB)" */
  label: string;
  /** Returns the file to send, rendering edits first when there are any. */
  prepare: (onProgress: (percent: number) => void, signal: AbortSignal) => Promise<File>;
}

interface ShareDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Leave out to offer receiving only. */
  source?: ShareSource | null;
}

const IDLE_PROGRESS: TransferProgress = { bytes: 0, total: 0, speed: 0, eta: 0, state: 'idle' };

const STATUS: Record<ConnectionState, string> = {
  idle: 'Not connected',
  'creating-offer': 'Creating code...',
  'waiting-answer': 'Waiting for reply code',
  connecting: 'Connecting...',
  connected: 'Connected',
  receiving: 'Transferring...',
  complete: 'Complete!',
  error: 'Error',
};

function useWebRTCShare() {
  const shareRef = useRef<WebRTCShare | null>(null);
  const [state, setState] = useState<ConnectionState>('idle');
  const [progress, setProgress] = useState<TransferProgress>(IDLE_PROGRESS);

  const getShare = useCallback(() => {
    if (!shareRef.current) {
      let lastUpdate = 0;
      let lastState: ConnectionState = 'idle';
      const share = new WebRTCShare(() => {
        // Chunks arrive thousands of times a second; the screen needs ten
        const now = Date.now();
        if (share.getState() === lastState && now - lastUpdate < 100) return;
        lastUpdate = now;
        lastState = share.getState();
        setState(lastState);
        setProgress(share.getTransferProgress());
      });
      shareRef.current = share;
    }
    return shareRef.current;
  }, []);

  useEffect(() => () => shareRef.current?.cleanup(), []);

  return { state, progress, getShare };
}

function CodeOutput({ label, code }: { label: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      ref.current?.select(); // clipboard blocked: leave it ready for Ctrl/Cmd+C
    }
  };
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">{label}</span>
        <Button size="sm" variant="outline" onClick={copy} className="gap-1">
          {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <textarea
        ref={ref}
        aria-label={label}
        className="h-24 w-full rounded-md border bg-muted p-2 text-xs font-mono"
        value={code}
        readOnly
        onFocus={(e) => e.target.select()}
      />
    </div>
  );
}

function CodeInput({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="block space-y-1">
      <span className="text-sm font-medium">{label}</span>
      <textarea
        className="h-24 w-full rounded-md border bg-background p-2 text-xs font-mono"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Paste the code here..."
      />
    </label>
  );
}

function Spinner({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2 py-2 text-sm">
      <Loader2 className="h-4 w-4 animate-spin" />
      <span>{children}</span>
    </div>
  );
}

function TransferStatus({ progress }: { progress: TransferProgress }) {
  const percent = progress.total > 0 ? Math.round((progress.bytes / progress.total) * 100) : 0;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-sm">
        <span>Transfer progress</span>
        <span>{percent}%</span>
      </div>
      <Progress value={percent} />
      <div className="flex justify-between text-xs text-muted-foreground">
        <span>
          {formatBytes(progress.bytes)} / {formatBytes(progress.total)}
        </span>
        <span>
          {formatBytes(progress.speed)}/s
          {progress.eta > 0 && `, ${progress.eta}s left`}
        </span>
      </div>
    </div>
  );
}

export function ShareDialog({ open, onOpenChange, source }: ShareDialogProps) {
  const { state, progress, getShare } = useWebRTCShare();
  const [activeTab, setActiveTab] = useState<'share' | 'receive' | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [renderPercent, setRenderPercent] = useState<number | null>(null);
  const [myCode, setMyCode] = useState('');
  const [theirCode, setTheirCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const reset = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    getShare().cleanup();
    setActiveTab(null);
    setFile(null);
    setRenderPercent(null);
    setMyCode('');
    setTheirCode('');
    setBusy(false);
    setError(null);
  }, [getShare]);

  useEffect(() => {
    if (!open) reset();
  }, [open, reset]);
  useEffect(() => () => abortRef.current?.abort(), []);

  /** Runs one step, showing any failure in the dialog. */
  const run = useCallback(async (step: (signal: AbortSignal) => Promise<void>) => {
    const controller = new AbortController();
    abortRef.current = controller;
    setError(null);
    setBusy(true);
    try {
      await step(controller.signal);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!controller.signal.aborted) {
        setBusy(false);
        setRenderPercent(null);
      }
    }
  }, []);

  const startOver = () => {
    const tab = activeTab;
    reset();
    setActiveTab(tab);
  };

  const createInvite = () =>
    run(async (signal) => {
      if (!source) return;
      const prepared = await source.prepare(setRenderPercent, signal);
      signal.throwIfAborted();
      setFile(prepared);
      setRenderPercent(null);
      setMyCode(await getShare().createOffer());
    });

  const connect = () =>
    run(async () => {
      await getShare().acceptAnswer(theirCode);
    });

  const receive = () =>
    run(async () => {
      setMyCode(await getShare().receiveOffer(theirCode));
    });

  const send = () =>
    run(async () => {
      if (file) await getShare().sendFile(file);
    });

  const started = state !== 'idle' || busy;
  const received = state === 'complete' ? getShare().getReceivedFile() : null;
  const shownError = error ?? progress.error;

  const footer = (
    <>
      {shownError && (
        <div role="alert" className="flex items-start gap-2 text-sm text-destructive">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{shownError}</span>
        </div>
      )}
      {started && state !== 'complete' && (
        <Button variant="outline" size="sm" onClick={startOver}>
          {state === 'error' ? 'Start over' : 'Cancel'}
        </Button>
      )}
    </>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-lg"
        // Switching to a chat app to swap codes must not drop the connection
        onInteractOutside={(e) => {
          if (started) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>{source ? 'P2P Share' : 'Receive a video'}</DialogTitle>
          <DialogDescription>
            The video goes straight from one browser to the other. Swap two codes over chat or email to
            connect, and keep both windows open until it is done.
          </DialogDescription>
        </DialogHeader>

        <Tabs value={activeTab ?? (source ? 'share' : 'receive')} onValueChange={(v) => setActiveTab(v as 'share' | 'receive')}>
          {source && (
            <TabsList className="grid w-full grid-cols-2">
              <TabsTrigger value="share" disabled={started}>
                Send
              </TabsTrigger>
              <TabsTrigger value="receive" disabled={started}>
                Receive
              </TabsTrigger>
            </TabsList>
          )}

          <TabsContent value="share" className="space-y-4">
            <Badge variant={state === 'error' ? 'destructive' : 'secondary'}>{STATUS[state]}</Badge>

            {state === 'idle' && source && (
              <div className="flex flex-col gap-3">
                <p className="text-sm text-muted-foreground">Ready to send: {source.label}</p>
                {renderPercent !== null ? (
                  <Spinner>Rendering your edits... {Math.floor(renderPercent)}%</Spinner>
                ) : (
                  <Button onClick={createInvite} disabled={busy}>
                    <Link2 className="mr-2 h-4 w-4" />
                    Create invite code
                  </Button>
                )}
              </div>
            )}

            {state === 'creating-offer' && <Spinner>Creating your invite code...</Spinner>}

            {state === 'waiting-answer' && myCode && (
              <div className="space-y-3">
                <CodeOutput label="1. Send this invite code to the receiver" code={myCode} />
                <CodeInput label="2. Paste their reply code" value={theirCode} onChange={setTheirCode} />
                <Button onClick={connect} disabled={!theirCode.trim() || busy}>
                  Connect
                </Button>
              </div>
            )}

            {state === 'connecting' && <Spinner>Establishing connection...</Spinner>}

            {state === 'connected' && file && (
              <div className="space-y-3">
                <div className="flex items-center gap-2 text-sm">
                  <Wifi className="h-4 w-4 text-green-500" />
                  <span>Connected! Ready to send.</span>
                </div>
                <Button onClick={send} disabled={busy} className="max-w-full">
                  <FileVideo className="mr-2 h-4 w-4 shrink-0" />
                  <span className="truncate">
                    Send {file.name} ({formatBytes(file.size)})
                  </span>
                </Button>
              </div>
            )}

            {(state === 'receiving' || state === 'complete') && <TransferStatus progress={progress} />}
            {state === 'complete' && (
              <div className="flex items-center gap-2 text-sm text-green-500">
                <Check className="h-4 w-4" />
                <span>File sent successfully!</span>
              </div>
            )}
            {footer}
          </TabsContent>

          <TabsContent value="receive" className="space-y-4">
            <Badge variant={state === 'error' ? 'destructive' : 'secondary'}>{STATUS[state]}</Badge>

            {state === 'idle' && (
              <div className="space-y-3">
                <CodeInput label="1. Paste the sender's invite code" value={theirCode} onChange={setTheirCode} />
                <Button onClick={receive} disabled={!theirCode.trim() || busy}>
                  {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Create reply code
                </Button>
              </div>
            )}

            {state === 'connecting' && myCode && (
              <div className="space-y-3">
                <CodeOutput label="2. Send this reply code back to the sender" code={myCode} />
                <Spinner>Waiting for the sender to connect...</Spinner>
              </div>
            )}

            {state === 'connected' && <Spinner>Connected! Waiting for the sender to start...</Spinner>}
            {state === 'receiving' && <TransferStatus progress={progress} />}

            {received && (
              <div className="space-y-3">
                <div className="flex items-center gap-2 text-sm text-green-500">
                  <Check className="h-4 w-4" />
                  <span>File received!</span>
                </div>
                <div className="rounded-md border p-3">
                  <p className="break-all text-sm font-medium">{received.name}</p>
                  <p className="text-xs text-muted-foreground">{formatBytes(received.size)}</p>
                </div>
                <Button onClick={() => downloadBlob(received, received.name)}>
                  <Download className="mr-2 h-4 w-4" />
                  Download
                </Button>
              </div>
            )}
            {footer}
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
