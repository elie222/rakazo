import type { ModelConnectInput } from "@autobots/contracts";
import { modelRoutingId } from "@autobots/contracts";
import type { Api, Model } from "@earendil-works/pi-ai";

type ProjectRouting = { projectId?: string; region?: string };

/** Keep legacy key-only connections working; explicit routing must be complete and path-safe. */
export function vertexRoutingForConnect(
  input: Pick<ModelConnectInput, "provider" | "projectId" | "region">,
  previous?: ProjectRouting,
): ProjectRouting | undefined {
  if (input.provider !== "google-vertex") return undefined;
  const projectId = input.projectId ?? previous?.projectId;
  const region = input.region ?? previous?.region;
  if (projectId === undefined && region === undefined) return undefined;
  const regionId = modelRoutingId(region);
  // The region is also a DNS label prefix; leave room for "-aiplatform".
  if (
    !modelRoutingId(projectId) ||
    !regionId ||
    regionId.length > 52 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(regionId)
  ) {
    throw new Error("Enter a valid project ID and region.");
  }
  return { projectId: projectId?.trim(), region: region?.trim() };
}

export function withVertexRouting<T extends Model<Api>>(model: T, config: ProjectRouting): T {
  if (model.provider !== "google-vertex") return model;
  const routing = vertexRoutingForConnect({ provider: model.provider, ...config });
  if (!routing) return model;
  // Pi's Vertex adapter treats a versioned custom URL as a collection root. The SDK
  // appends publishers/google/models/<id> while retaining API-key authentication.
  const host =
    routing.region === "global"
      ? "aiplatform.googleapis.com"
      : `${routing.region}-aiplatform.googleapis.com`;
  return {
    ...model,
    baseUrl: `https://${host}/v1/projects/${routing.projectId}/locations/${routing.region}`,
  };
}
