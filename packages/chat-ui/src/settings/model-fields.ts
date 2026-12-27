import type {
  ModelApiProtocol,
  ModelCredential,
  ModelHeaderRow,
  ThinkingLevel,
} from "@rakazo/contracts";
import { savedCompatibleEndpointMatches } from "@rakazo/contracts";
import type { ConnectionFormFields } from "@rakazo/core";
import { useCallback, useState } from "react";

/** Hydrate the provider's saved fields separately from keys and custom headers,
 * which belong to the current edit and never come back from the server. */
export function useModelConnectionFields(credential?: ModelCredential) {
  const [enabledModelIds, setEnabledModelIds] = useState<string[]>([]);
  const [apiKey, setApiKey] = useState("");
  const [accountId, setAccountId] = useState("");
  const [gatewayId, setGatewayId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [region, setRegion] = useState("global");
  const [zeroDataRetention, setZeroDataRetention] = useState(false);
  const [daybreak, setDaybreak] = useState(false);
  const [baseUrl, setBaseUrl] = useState("");
  const [affinityEdit, setSessionAffinity] = useState<boolean>();
  const [apiProtocol, setApiProtocol] = useState<ModelApiProtocol>("chat-completions");
  const [headerRows, setHeaderRows] = useState<ModelHeaderRow[] | null>(null);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel | null>(null);
  const applyFields = useCallback((fields: ConnectionFormFields) => {
    setEnabledModelIds(fields.enabledModelIds);
    setBaseUrl(fields.baseUrl);
    setSessionAffinity(undefined);
    setApiProtocol(fields.apiProtocol);
    setThinkingLevel(fields.thinkingLevel);
    setAccountId(fields.accountId);
    setGatewayId(fields.gatewayId);
    setProjectId(fields.projectId ?? "");
    setRegion(fields.region ?? "global");
    setZeroDataRetention(fields.zeroDataRetention ?? false);
    setDaybreak(fields.daybreak ?? false);
  }, []);

  return {
    enabledModelIds,
    setEnabledModelIds,
    apiKey,
    setApiKey,
    accountId,
    setAccountId,
    gatewayId,
    setGatewayId,
    projectId,
    setProjectId,
    region,
    setRegion,
    zeroDataRetention,
    setZeroDataRetention,
    daybreak,
    setDaybreak,
    baseUrl,
    setBaseUrl,
    sessionAffinity:
      affinityEdit ??
      (credential?.cacheCapabilities?.sessionAffinity === true &&
        savedCompatibleEndpointMatches(baseUrl, credential.baseUrl)),
    setSessionAffinity,
    apiProtocol,
    setApiProtocol,
    headerRows,
    setHeaderRows,
    thinkingLevel,
    setThinkingLevel,
    applyFields,
  };
}
