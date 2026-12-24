import type { ToolQuestion, ToolQuestionAnswer } from "@rakazo/contracts";

export interface AdapterContext {
  /** A running check made to use the machine may extend its provider deadline. */
  forExecution?: boolean;
  operationId: string;
  traceId: string;
  spaceId: string;
  userId: string;
  botId?: string;
  runId?: string;
  /** A stored route selects by identity, so discovery may include colliding display names. */
  pinnedWatch?: boolean;
  /** Offer MCP catalogs without connecting to remote servers during chat setup. */
  mcpDiscovery?: "deferred" | "resume";
  /** Opaque fence for releasing a graphical screen without tearing down its replacement. */
  screenLeaseId?: string;
  /** Retain a completed run's screen for reuse by this bot. */
  keepScreenWarm?: boolean;
  /** When releasing a screen after cancel, also stop orphaned browser work on that screen. */
  cancelRunWork?: boolean;
  /** Close the browser when the run's desktop route ends. */
  browserEgressActive?: boolean;
  signal: AbortSignal;
  /** Asks the person who owns the run a tool server's question and waits for the answer. Absent
   * when the run has nobody to ask; the question is then declined. */
  askPerson?: ToolAsk;
  /** Reads a file from the bot's computer for a tool's file input. Absent outside a run. */
  readComputerFile?: (path: string) => Promise<ComputerFile>;
  /** Organization identity for a managed connector authorization. */
  organizationId?: string;
  /** Connected external accounts available to this run, including their owning connector. */
  connectedConnections?: ConnectedConnector[];
}

/** The most bytes `readComputerFile` returns, and the most one tool call attaches in all. */
export const COMPUTER_FILE_MAX_BYTES = 50 * 1024 * 1024;

export interface ComputerFile {
  name: string;
  mimeType: string;
  content: Uint8Array;
}

export type ToolAsk = (question: ToolQuestion, signal: AbortSignal) => Promise<ToolQuestionAnswer>;

export interface ConnectedConnector {
  id: string;
  connectorId: string;
  externalId: string;
  displayName: string;
  providerRef?: string;
  organizationId?: string;
}

export interface AdapterDescriptor<TCapabilities> {
  id: string;
  contractVersion: string;
  adapterVersion: string;
  capabilities: TCapabilities;
}
