import type { PrismaClient } from "@rakazo/db";
import { allowedCapabilityInstallWhere, availableInSpace } from "@rakazo/db";
import { z } from "zod";
import { uniquifyInstalledToolName } from "../tools/lazy-tool-catalog.js";
import {
  AuthSchema,
  HeaderName,
  isSensitiveHeader,
  PublicHeadersSchema,
} from "./connector-http.js";
import { GraphqlConfigSchema } from "./graphql-connectors.js";

const ModelHeaderName = HeaderName.refine(
  (name) => !isSensitiveHeader(name),
  "Sensitive headers cannot be model-controlled",
);
const ApiOperationSchema = z.object({
  id: z.string().min(1).max(160),
  name: z.string().min(1).max(160).optional(),
  description: z.string().max(2_000).optional(),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string().startsWith("/").max(2_048),
  inputSchema: z.record(z.string(), z.unknown()).default({
    type: "object",
    properties: {},
  }),
  readOnly: z.boolean().default(false),
  queryParameters: z.array(z.string().min(1).max(120)).default([]),
  formObjectQueryParameters: z.array(z.string().min(1).max(120)).optional(),
  commaSeparatedQueryParameters: z.array(z.string().min(1).max(120)).optional(),
  headerParameters: z.array(ModelHeaderName).default([]),
  /** The JSON media type the request body is sent as, when the API does not take `application/json`. */
  bodyMediaType: z
    .string()
    .regex(/^application\/[\w.+-]+$/)
    .max(120)
    .optional(),
});

export const ApiConfigSchema = z.object({
  auth: AuthSchema,
  headers: PublicHeadersSchema,
  operations: z.array(ApiOperationSchema).min(1).max(100),
});

/** A policy can hide a saved watch's tool. Check only local metadata, never a blocked endpoint. */
export async function isBlockedApiTool(
  prisma: PrismaClient,
  scope: { spaceId: string; userId: string },
  tool: string,
): Promise<boolean> {
  const allowed = await allowedCapabilityInstallWhere(prisma, scope.spaceId);
  if (!Object.keys(allowed).length) return false;
  const blocked = await prisma.capabilityInstall.findMany({
    where: {
      ...availableInSpace(scope),
      kind: { in: ["api", "graphql"] },
      NOT: { AND: [allowed] },
    },
    select: { id: true, kind: true, config: true },
  });
  return blocked.some((install) => {
    const schema = install.kind === "api" ? ApiConfigSchema : GraphqlConfigSchema;
    const config = schema.safeParse(install.config);
    return (
      config.success &&
      config.data.operations.some((operation) => {
        const name = operation.name ?? operation.id;
        return name === tool || uniquifyInstalledToolName(install.id, name) === tool;
      })
    );
  });
}

export type ApiOperation = z.infer<typeof ApiOperationSchema>;
