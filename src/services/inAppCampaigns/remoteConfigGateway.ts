import { isDeepStrictEqual } from "node:util";
import type { Firestore } from "firebase-admin/firestore";
import type { RemoteConfig, RemoteConfigParameter, RemoteConfigTemplate } from "firebase-admin/remote-config";
import { CAMPAIGNS_PARAMETER } from "./types";

/** Retries after the first try when the template changed between the read and the publish. */
export const CONFLICT_RETRIES = 3;
const MAX_DESCRIPTION_CHARACTERS = 200;

export interface RemoteConfigPublish {
  /**
   * Makes the value. Called again on every attempt, always after the template was read, so that
   * of two admins publishing at once the later one carries both changes.
   */
  buildValue: () => Promise<string>;
  /** Shown in Remote Config's version history. */
  description: string;
}

/** Puts the `in_app_campaigns` value where phones read it. Rejects when it could not. */
export interface RemoteConfigGateway {
  publish(request: RemoteConfigPublish): Promise<{ version: string | null }>;
}

/** The parts of the Admin SDK's Remote Config client the gateway uses. */
export type RemoteConfigClient = Pick<RemoteConfig, "getTemplate" | "validateTemplate" | "publishTemplate">;

/**
 * The live gateway.
 *
 * The template holds every switch of the app, so each publish starts from the current template,
 * changes one default value, checks that nothing else differs, and publishes with the template's
 * etag, which Remote Config refuses if anyone else published in between.
 */
export class LiveRemoteConfigGateway implements RemoteConfigGateway {
  constructor(
    private readonly client: () => RemoteConfigClient,
    private readonly wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  ) {}

  async publish(request: RemoteConfigPublish): Promise<{ version: string | null }> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.publishOnce(request);
      } catch (error) {
        if (!isConflict(error) || attempt >= CONFLICT_RETRIES) throw error;
        await this.wait(250 * 2 ** attempt);
      }
    }
  }

  private async publishOnce({ buildValue, description }: RemoteConfigPublish): Promise<{ version: string | null }> {
    const client = this.client();
    const current = plainTemplate(await client.getTemplate());
    const next = withCampaignsValue(current, await buildValue());
    next.version = { description: description.slice(0, MAX_DESCRIPTION_CHARACTERS) };
    assertOnlyCampaignsChanged(current, next);
    await client.validateTemplate(next);
    const published = await client.publishTemplate(next);
    const version = published.version?.versionNumber;
    return { version: version === undefined ? null : String(version) };
  }
}

/**
 * The gateway under the Functions emulator, which has no Remote Config: it keeps the value and a
 * publish counter in one Firestore document, where a test or a developer can read them.
 */
export class EmulatorRemoteConfigGateway implements RemoteConfigGateway {
  static readonly DOCUMENT = `emulator_remote_config/${CAMPAIGNS_PARAMETER}`;

  constructor(private readonly db: () => Firestore) {}

  async publish({ buildValue, description }: RemoteConfigPublish): Promise<{ version: string | null }> {
    const db = this.db();
    const ref = db.doc(EmulatorRemoteConfigGateway.DOCUMENT);
    const counter = await db.runTransaction(async (transaction) => {
      const next = Number((await transaction.get(ref)).get("counter") ?? 0) + 1;
      transaction.set(ref, { value: await buildValue(), counter: next, description });
      return next;
    });
    return { version: String(counter) };
  }
}

/**
 * Whether campaigns go to the emulator's document instead of Remote Config: only under the
 * Functions emulator, and only when Firestore is the emulator's too or the project is a demo one.
 * Anything else could write the stand-in into the live project's Firestore.
 */
export function usesEmulatorRemoteConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  const projectId = env.GCLOUD_PROJECT ?? env.GOOGLE_CLOUD_PROJECT ?? "";
  return env.FUNCTIONS_EMULATOR === "true" && (projectId.startsWith("demo-") || Boolean(env.FIRESTORE_EMULATOR_HOST));
}

/** A copy of `template` whose campaigns parameter has `value` as its default; conditional values stay. */
export function withCampaignsValue(template: RemoteConfigTemplate, value: string): RemoteConfigTemplate {
  const next = structuredClone(template);
  const parameter = findCampaignsParameter(next);
  if (parameter) {
    parameter.defaultValue = { value };
  } else {
    next.parameters[CAMPAIGNS_PARAMETER] = {
      defaultValue: { value },
      description: "In-app campaigns. Written by adminInAppCampaigns from the admin portal; do not edit by hand.",
      valueType: "JSON" as RemoteConfigParameter["valueType"],
    };
  }
  return next;
}

/** Throws when `next` differs from `current` in anything but the campaigns default value and the version note. */
export function assertOnlyCampaignsChanged(current: RemoteConfigTemplate, next: RemoteConfigTemplate): void {
  const existed = findCampaignsParameter(current) !== undefined;
  const rest = (template: RemoteConfigTemplate) => {
    const { version: _version, ...copy } = structuredClone(template);
    if (existed) {
      delete findCampaignsParameter(copy)?.defaultValue;
    } else {
      delete copy.parameters[CAMPAIGNS_PARAMETER];
    }
    return copy;
  };
  if (!isDeepStrictEqual(rest(current), rest(next))) {
    throw new Error(`Refused to publish: the template differs in more than ${CAMPAIGNS_PARAMETER}.`);
  }
}

/** The parameter wherever the console put it: at the top level or inside a group. */
function findCampaignsParameter(template: Pick<RemoteConfigTemplate, "parameters" | "parameterGroups">): RemoteConfigParameter | undefined {
  return [template, ...Object.values(template.parameterGroups)]
    .map((holder) => holder.parameters?.[CAMPAIGNS_PARAMETER])
    .find((parameter) => parameter !== undefined);
}

/** The template as plain data; the SDK's own object has getters a clone would lose. */
function plainTemplate(template: RemoteConfigTemplate): RemoteConfigTemplate {
  const { conditions, parameters, parameterGroups, etag } = template;
  return structuredClone({ conditions, parameters, parameterGroups, etag });
}

/** Remote Config answers an outdated etag with `[VERSION_MISMATCH]` under one of these statuses. */
function isConflict(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return (
    code === "remote-config/aborted" ||
    code === "remote-config/failed-precondition" ||
    (typeof message === "string" && message.includes("VERSION_MISMATCH"))
  );
}
