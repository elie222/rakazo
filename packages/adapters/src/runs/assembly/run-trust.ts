import type { MessageBlock } from "@rakazo/contracts";
import type { ActionApprovalRule } from "@rakazo/core";
import {
  BACKGROUND_HELPER_TRIGGER,
  connectorKindFromToolName,
  containsMeetingTranscript,
  HELPER_RESULT_TRIGGER,
  inboundRoutinePrompts,
  isQuestionAskBlock,
  resolveAskChoice,
  SITE_SENDING_TOOLS,
  siteAlwaysAllowed,
} from "@rakazo/core";
import { sitesInText, urlSite } from "@rakazo/core/egress";
import {
  findAutoReviewPreference,
  JsonColumnMismatchError,
  listApprovalRules,
  readMessageBlocks,
  reportJsonColumnOnce,
  storedBatchActions,
  storedMessageBlocks,
} from "@rakazo/db";
import { approvalRequestRoute } from "../../approvals/approval-effect.js";
import {
  REVIEW_OWNER_MESSAGES,
  REVIEW_OWNER_MESSAGES_WINDOW_MS,
} from "../../approvals/review-owner-messages.js";
import type { EffectiveModelRole } from "../../models/model-roles.js";
import { effectiveApprovalModel } from "../../models/model-roles.js";
import { routineTaskInstructions } from "../../routines/routine-watch.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { CATALOG_APPROVAL_TOOL, PASSED_EFFECT_STATUSES } from "../lifecycle/run-effects.js";
import { loadRunOrigin } from "../lifecycle/run-origin.js";
import { BUILTIN_AGENT_TOOL_NAMES } from "../tools/run-tool-selection.js";
import { modelCreditBillingEnabled } from "../turn/run-model.js";

/**
 * The connection a connector call reaches, for read trust. Installed APIs are told apart by their
 * resource, since their tool names share a prefix; other connectors by their tool-name kind.
 */
function connectorTrustKey(
  route: { connectorId?: string; resourceId?: string } | undefined,
  connectorKind: string,
): string {
  return route?.connectorId && route.resourceId
    ? `resource:${route.connectorId}:${route.resourceId}`
    : `kind:${connectorKind}`;
}

/**
 * Read trust for each app a batch reaches, since every batch shares one tool: a Gmail batch must
 * not make a later Slack read trusted, nor one server's batch a batch on another server. An action
 * outside every connected app keys by its own name.
 */
export function connectorTrustKeys(
  batchActions: readonly string[] | undefined,
  route: { connectorId?: string; resourceId?: string } | undefined,
  connectorKind: string,
  providers: string[],
): string[] {
  const connection = connectorTrustKey(route, connectorKind);
  // An empty batch has no known actions. Only a tool without batch metadata trusts its connection.
  if (!batchActions) return [connection];
  const apps = providers.map((provider) => provider.toLowerCase());
  return batchActions.map((name) => {
    const action = name.toLowerCase();
    const app = apps
      .filter((kind) => action === kind || action.startsWith(`${kind}_`))
      .sort((left, right) => right.length - left.length)[0];
    return `${connection}:${app ?? action}`;
  });
}

/** A run can cache restrictions, but a new organization policy can revoke a grant mid-run. */
export function createRunTrustLoaders(
  deps: ExecutorDeps,
  input: {
    run: {
      userId: string;
      spaceId: string;
      trigger: string;
      delegatedFromRunId?: string | null;
      threadId?: string;
      sourceMessageId?: string | null;
    };
    runId: string;
    botId: string;
    taskPrompt: string;
    ownerStartedRun: boolean;
    messagingChannelRun: boolean;
    sourceMessage: { id: string; role: string; blocks: unknown } | null;
    /** The owner's own chat-app message that started a messaging run; absent for anyone else. */
    ownerChatMessageBlocks?: MessageBlock[];
    connectedPlugins: readonly { provider: string }[];
  },
) {
  const {
    run,
    runId,
    botId,
    taskPrompt,
    ownerStartedRun,
    messagingChannelRun,
    sourceMessage,
    ownerChatMessageBlocks,
    connectedPlugins,
  } = input;
  let approvalRulesPromise: Promise<ActionApprovalRule[]> | undefined;
  const loadApprovalRules = () => {
    approvalRulesPromise ??= listApprovalRules(deps.prisma, {
      userId: run.userId,
      spaceId: run.spaceId,
    }).then((rules) => {
      if (rules.some((rule) => rule.effect === "always_allow")) approvalRulesPromise = undefined;
      return rules as ActionApprovalRule[];
    });
    return approvalRulesPromise;
  };
  // After the run itself changes a rule, later calls in this attempt read the rules again.
  const forgetApprovalRules = () => {
    approvalRulesPromise = undefined;
  };
  let approvalModelPromise: Promise<EffectiveModelRole> | undefined;
  const loadApprovalModel = () =>
    (approvalModelPromise ??= modelCreditBillingEnabled(deps).then((includedApproval) =>
      effectiveApprovalModel(
        deps,
        { userId: run.userId, spaceId: run.spaceId },
        {
          includedApproval,
        },
      ),
    ));
  let autoReviewPreferencePromise:
    | Promise<{ enabled: boolean; skipApprovals: boolean }>
    | undefined;
  const loadAutoReviewPreference = () => {
    autoReviewPreferencePromise ??= findAutoReviewPreference(deps.prisma, {
      userId: run.userId,
      spaceId: run.spaceId,
    }).then((row) => {
      if (row?.skipApprovals) autoReviewPreferencePromise = undefined;
      return row ?? { enabled: true, skipApprovals: false };
    });
    return autoReviewPreferencePromise;
  };
  const startingOwnerWords = async () => {
    // The executor passes chat-app blocks only for the owner's own message.
    const ownerBlocks =
      ownerStartedRun && !messagingChannelRun && sourceMessage?.role === "user"
        ? storedMessageBlocks(sourceMessage)
        : run.trigger === "messaging"
          ? ownerChatMessageBlocks
          : undefined;
    if (ownerBlocks) {
      return ownerText(ownerBlocks);
    }
    // Saved when the routine fired, so a later edit cannot change what this run judges.
    if (run.trigger === "routine") return routineTaskInstructions(taskPrompt);
    if (run.trigger === "webhook") {
      const routines = await deps.prisma.routine.findMany({
        where: { botId: botId, spaceId: run.spaceId, userId: run.userId },
        select: { name: true, prompt: true },
      });
      return inboundRoutinePrompts(taskPrompt, routines).join("\n\n");
    }
    return "";
  };
  // What the owner typed into this run's own question cards, which only the run's user can
  // answer. A picked option is the bot's wording, so only typed answers count.
  const ownerTypedAnswers = async () => {
    if (!run.threadId) return [];
    const messages = await deps.prisma.message.findMany({
      where: { threadId: run.threadId, runId, role: "bot" },
      orderBy: { seq: "asc" },
      select: { id: true, blocks: true },
    });
    return messages.flatMap((message) =>
      storedMessageBlocks(message).flatMap((block) => {
        if (
          block.kind !== "ask" ||
          !isQuestionAskBlock(block) ||
          block.status !== "answered" ||
          block.dismissed ||
          block.expired
        )
          return [];
        if (block.answers) return block.answers.flatMap((answer) => answer.otherAnswer ?? []);
        if (block.selectedIds) return block.otherAnswer ? [block.otherAnswer] : [];
        return block.answer?.trim() && !resolveAskChoice(block.answer, block.actions)
          ? [block.answer]
          : [];
      }),
    );
  };
  // The owner's own words for this run: the message they sent (in Rakazo or their own chat app),
  // or the instructions of the routine that started it, then what they typed into its cards. Never a bot, channel or webhook message,
  // or a tool result. These name the sites a run is given, and are all Auto Review sees of a new
  // site's run and of a memory save after outside content.
  let ownerWordsPromise: Promise<string> | undefined;
  const loadOwnerWords = () => {
    ownerWordsPromise ??= (async () => {
      if (run.trigger === BACKGROUND_HELPER_TRIGGER || run.trigger === HELPER_RESULT_TRIGGER) {
        // Delegation inherits privacy; outside speakers cannot authorize owner actions.
        if (messagingChannelRun) return "";
        const origin = await loadRunOrigin(deps.prisma, {
          ...run,
          id: runId,
          botId,
          delegatedFromRunId: run.delegatedFromRunId ?? null,
        });
        const message = origin?.sourceMessage;
        if (
          message?.role !== "user" ||
          message.authorUserId !== run.userId ||
          message.threadId !== origin?.threadId
        )
          return "";
        return ownerText(storedMessageBlocks(message));
      }
      const started = await startingOwnerWords();
      if (!ownerStartedRun || messagingChannelRun) return started;
      return [started, ...(await ownerTypedAnswers())].filter((text) => text.trim()).join("\n\n");
    })();
    return ownerWordsPromise;
  };
  // The owner's own earlier messages in the chat their message started this run from, oldest
  // first. Only their own chat messages count: never a bot's, a channel member's or a tool's.
  let earlierOwnerMessagesPromise: Promise<string[]> | undefined;
  const loadEarlierOwnerMessages = () => {
    earlierOwnerMessagesPromise ??= (async () => {
      // A chat-app run's message is not loaded with the run, so it is read here by the same checks.
      const sourceId =
        sourceMessage?.id ?? (run.trigger === "messaging" ? run.sourceMessageId : undefined);
      if (
        !run.threadId ||
        !ownerStartedRun ||
        messagingChannelRun ||
        !sourceId ||
        run.trigger === BACKGROUND_HELPER_TRIGGER ||
        run.trigger === HELPER_RESULT_TRIGGER
      )
        return [];
      const source = await deps.prisma.message.findUnique({
        where: { id: sourceId },
        select: { seq: true, threadId: true, authorUserId: true, role: true, createdAt: true },
      });
      if (
        source?.role !== "user" ||
        source.threadId !== run.threadId ||
        source.authorUserId !== run.userId
      )
        return [];
      const rows = await deps.prisma.message.findMany({
        where: {
          threadId: run.threadId,
          role: "user",
          authorUserId: run.userId,
          seq: { lt: source.seq },
          createdAt: {
            gte: new Date(source.createdAt.getTime() - REVIEW_OWNER_MESSAGES_WINDOW_MS),
          },
        },
        orderBy: { seq: "desc" },
        // Messages with only files or images hold no words, so look a little further back.
        take: REVIEW_OWNER_MESSAGES * 4,
        select: { id: true, blocks: true },
      });
      const kept: string[] = [];
      for (const row of rows) {
        const read = readMessageBlocks(row);
        // A message that lost entries may have lost the owner's limits, so the reviewer gets no
        // earlier messages rather than a partial history that reads as permission.
        if (!read.intact) return [];
        const text = ownerText(read.blocks);
        if (text.trim()) kept.push(text);
        if (kept.length === REVIEW_OWNER_MESSAGES) break;
      }
      return kept.reverse();
    })();
    return earlierOwnerMessagesPromise;
  };
  let trustedSitesPromise: Promise<Set<string>> | undefined;
  const loadTrustedSites = () => {
    trustedSitesPromise ??= deps.prisma.externalEffect
      .findMany({
        where: {
          runId,
          kind: { in: [...SITE_SENDING_TOOLS] },
          status: { in: PASSED_EFFECT_STATUSES },
        },
        select: { request: true, reviewDecision: true },
      })
      .then(async (rows) => {
        const sites = sitesInText(await loadOwnerWords());
        for (const row of rows) {
          // Auto Review passed that one URL on what it carried; the owner never gave the site.
          if (row.reviewDecision === "pass") continue;
          const url = (row.request as { url?: unknown } | null)?.url;
          const site = typeof url === "string" ? urlSite(url) : undefined;
          if (site) sites.add(site);
        }
        return sites;
      });
    return trustedSitesPromise;
  };
  const routineNamesNewSite = async (prompt: string) => {
    const trusted = await loadTrustedSites();
    const rules = await loadApprovalRules();
    return [...sitesInText(prompt)].some(
      (site) => !trusted.has(site) && !siteAlwaysAllowed(rules, site),
    );
  };
  let trustedConnectorsPromise: Promise<Set<string>> | undefined;
  const loadTrustedConnectors = () => {
    const providers = connectedPlugins.map((plugin) => plugin.provider);
    trustedConnectorsPromise ??= deps.prisma.externalEffect
      .findMany({
        where: { runId, status: { in: PASSED_EFFECT_STATUSES } },
        select: { id: true, kind: true, request: true, batchActions: true },
      })
      .then(
        (rows) =>
          new Set(
            rows
              .filter((row) => !BUILTIN_AGENT_TOOL_NAMES.has(row.kind))
              .flatMap((row) => {
                try {
                  return connectorTrustKeys(
                    storedBatchActions(row.batchActions, row.id)?.map((action) =>
                      typeof action === "string" ? action : action.path,
                    ),
                    approvalRequestRoute(row.request, CATALOG_APPROVAL_TOOL),
                    connectorKindFromToolName(row.kind, providers),
                    providers,
                  );
                } catch (error) {
                  if (!(error instanceof JsonColumnMismatchError)) throw error;
                  reportJsonColumnOnce(
                    "Skipping connector trust for invalid batch actions",
                    error.row,
                  );
                  return [];
                }
              }),
          ),
      );
    return trustedConnectorsPromise;
  };
  // Channel and webhook text this run took in mid-turn is not the owner's. Rows queued
  // before origins were recorded are recognized by their channel message.
  const receivedOutsideMessage = async () =>
    Boolean(
      await deps.prisma.steeringMessage.findFirst({
        where: {
          runId,
          claimedAt: { not: null },
          OR: [
            { originTrigger: { not: null } },
            { message: { blocks: { array_contains: [{ kind: "channel_message" }] } } },
          ],
        },
        select: { id: true },
      }),
    );
  return {
    loadApprovalRules,
    forgetApprovalRules,
    loadApprovalModel,
    loadAutoReviewPreference,
    loadOwnerWords,
    loadEarlierOwnerMessages,
    loadTrustedSites,
    routineNamesNewSite,
    loadTrustedConnectors,
    receivedOutsideMessage,
  };
}

function ownerText(blocks: readonly MessageBlock[]) {
  return blocks
    .flatMap((block) =>
      block.kind === "text" && !containsMeetingTranscript(block.text) ? [block.text] : [],
    )
    .join("\n");
}
