// Hosted playback shares one HostedSession across a speakText call's utterances, so
// Pause/Resume/Stop keep working across the gap between them.

let hostedSpeechSession = 0;

export function startHostedSpeechSession(): number {
  return ++hostedSpeechSession;
}

export function isCurrentHostedSpeechSession(session: number): boolean {
  return session === hostedSpeechSession;
}

type HostedPlayerHandle = { pause(): void; resume(): void; stopNow(): void };

export class HostedSession {
  private paused = false;
  private stopped = false;
  private player: HostedPlayerHandle | null = null;

  constructor(
    private readonly generation: number,
    private onPlaybackStart?: () => void,
  ) {}
  onStarted() {
    if (this.isStopped || this.paused) return;
    this.onPlaybackStart?.();
    this.onPlaybackStart = undefined;
  }

  get isStopped(): boolean {
    return this.stopped || !isCurrentHostedSpeechSession(this.generation);
  }

  get isPaused(): boolean {
    return this.paused;
  }

  setPlayer(player: HostedPlayerHandle | null): void {
    this.player = player;
    if (player && this.paused) player.pause();
  }

  pause(): void {
    this.paused = true;
    this.player?.pause();
  }

  resume(): void {
    this.paused = false;
    this.player?.resume();
  }

  stop(): void {
    this.stopped = true;
    this.player?.stopNow();
  }
}
