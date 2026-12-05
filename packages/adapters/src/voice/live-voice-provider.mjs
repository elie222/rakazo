/**
 * @typedef {object} LiveVoiceSession
 * @property {(audio: Buffer) => void} pushAudio One 20 ms, 16 kHz mono PCM16LE frame.
 * @property {(result: {id: string, text: string}) => boolean | void | Promise<boolean | void>} [deliverTaskResult]
 * @property {(id: string) => void} [discardTask] A request with this ID was superseded.
 * @property {() => void} close
 */

/**
 * @typedef {object} LiveVoiceHandlers
 * @property {() => void} ready
 * @property {(audio: Buffer) => void} audio 24 kHz mono PCM16LE playback.
 * @property {(transcript: {speaker: 'user' | 'assistant', text: string, startMs?: number, endMs?: number, final?: boolean, replace?: boolean}) => void} transcript A replace event contains the full current caption.
 * @property {() => void} interrupt Clear queued playback from the interrupted reply.
 * @property {(task: {id: string, text: string}) => void} [task] Delegate a user request to the selected bot.
 * @property {(message: string) => void} error A message that can be shown to the user.
 * @property {() => void} closed
 */

/**
 * @typedef {object} LiveRecognitionHandlers
 * @property {() => void} ready
 * @property {(id: string) => void} speechStarted
 * @property {(id: string, text: string) => void} partial A revisable snapshot of this speech item.
 * @property {(id: string, text: string) => void} transcript A final result for this speech item.
 * @property {(id: string) => void} failed An individual speech item could not be recognized.
 * @property {(message: string) => void} error A fatal connection error that can be shown to the user.
 * @property {() => void} closed An unexpected disconnect.
 */

/** @typedef {{field: string, equals: string}} LiveVoiceFieldCondition */

/**
 * @typedef {object} LiveVoiceProvider
 * @property {string} id Stable identifier for selecting the provider.
 * @property {string} label Display name.
 * @property {'native' | 'cascade'} [mode] How the service produces conversational audio.
 * @property {Array<{id: string, label: string, type: 'text' | 'password' | 'select', required?: boolean, options?: Array<{value: string, label: string}>, default?: string, visibleWhen?: LiveVoiceFieldCondition}>} fields Conditions refer to earlier fields.
 * @property {Array<{label: string, when: LiveVoiceFieldCondition}>} [audioRecipients] A separate service receives the audio when selected.
 * @property {(env: NodeJS.ProcessEnv) => Record<string, string | undefined>} [defaultConfig] Server-only defaults.
 * @property {(config: Record<string, string>) => void} [validate] Check provider-specific configuration before connecting.
 * @property {(WebSocket: typeof import('ws').WebSocket, config: Record<string, string>, handlers: LiveVoiceHandlers, options?: {botTasks: boolean}) => LiveVoiceSession} connect
 */

/** @param {LiveVoiceProvider} provider */
export function publicLiveVoiceProvider(provider, env) {
  const { id, label, mode, fields } = provider;
  const defaults = provider.defaultConfig?.(env) ?? {};
  return {
    id,
    label,
    mode,
    audioRecipients: provider.audioRecipients,
    fields: fields.map((field) => {
      const serverValue = defaults[field.id]?.trim();
      const hasSelectDefault =
        field.type === "select" && field.options?.some((option) => option.value === serverValue);
      return {
        id: field.id,
        label: field.label,
        type: field.type,
        required: field.required === true && !serverValue,
        options: field.type === "select" ? field.options : undefined,
        visibleWhen: field.visibleWhen,
        default:
          field.type === "password" ? undefined : hasSelectDefault ? serverValue : field.default,
      };
    }),
  };
}

/** @param {LiveVoiceProvider} provider */
export function readLiveVoiceConfig(provider, input, env) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("请检查语音服务的连接配置。");
  }

  const defaults = provider.defaultConfig?.(env) ?? {};
  const config = {};
  for (const field of provider.fields) {
    if (field.visibleWhen && config[field.visibleWhen.field] !== field.visibleWhen.equals) continue;
    const supplied = Object.hasOwn(input, field.id) ? input[field.id] : undefined;
    if (supplied !== undefined && typeof supplied !== "string") {
      throw new Error(`请检查「${field.label}」的格式。`);
    }
    const value = supplied?.trim() || defaults[field.id]?.trim() || field.default || "";
    if (!value && field.required) throw new Error(`请填写「${field.label}」。`);
    if (
      value.length > 512 ||
      (field.type === "password" && /[^\x21-\x7e]/.test(value)) ||
      (field.type === "select" && value && !field.options?.some((option) => option.value === value))
    ) {
      throw new Error(`请检查「${field.label}」的格式。`);
    }
    config[field.id] = value;
  }
  provider.validate?.(config);
  return config;
}
