import type { MeetingCalendarAccount } from "@rakazo/contracts";
import { cancelResponseBody } from "@rakazo/core";
import { XMLParser } from "fast-xml-parser";
import { readBoundedText } from "../../../integrations/connector-http.js";

const MAX_DISCOVERY_BYTES = 1024 * 1024;
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const MAX_OBJECT_BYTES = 1024 * 1024;
const MAX_CALENDARS = 50;

export interface CalDavAccount extends MeetingCalendarAccount {
  /** The calendar homes found at sign-in, so syncs skip principal discovery. */
  homeUrls?: string[];
  principal?: string;
}

interface CalDavCalendar {
  owner?: string;
  url: string;
  name: string;
  timeZone?: string;
}

interface CalDavObject {
  url: string;
  data: string;
  etag?: string;
}

/** The server refused these credentials. */
export class CalDavAuthError extends Error {
  constructor() {
    super("The calendar server refused the username or app password.");
    this.name = "CalDavAuthError";
  }
}

/** The server answered, but not like a CalDAV server. */
export class CalDavProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CalDavProtocolError";
  }
}

class MissingCollection extends CalDavProtocolError {}

const parser = new XMLParser({
  removeNSPrefix: true,
  // Keep attributes: supported components are named in <comp name="VEVENT"/>.
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  trimValues: true,
  // Servers often escape the CR of iCalendar line endings as a character reference.
  htmlEntities: true,
  isArray: (name) => ["response", "propstat", "href", "comp"].includes(name),
});

type Node = Record<string, unknown>;

function asNode(value: unknown): Node | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Node) : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === undefined ? [] : [value];
}

function text(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const node = asNode(value);
  const inner = node?.["#text"];
  return typeof inner === "string" ? inner : undefined;
}

/** The successful properties of each response in a multistatus document. */
function multistatus(body: string): { href: string; props: Node }[] {
  let document: unknown;
  try {
    document = parser.parse(body);
  } catch {
    throw new CalDavProtocolError("The calendar server returned unreadable XML.");
  }
  const top = asNode(document);
  if (!top || !("multistatus" in top)) {
    throw new CalDavProtocolError("The calendar server did not return a multistatus.");
  }
  // An empty <multistatus/>, such as a calendar with no events in range, parses as "".
  const root = asNode(top.multistatus);
  if (top.multistatus === "") return [];
  if (
    !root ||
    root["#text"] ||
    (!root.response && Object.keys(root).some((key) => !key.startsWith("@_")))
  )
    throw new CalDavProtocolError("Invalid calendar multistatus.");
  return asArray(root.response).flatMap((response) => {
    const node = asNode(response);
    const href = asArray(node?.href).map(text).find(Boolean);
    if (!node || !href) throw new CalDavProtocolError("Missing calendar response href.");
    const props: Node = {};
    for (const propstat of asArray(node.propstat)) {
      const stat = asNode(propstat);
      const status = text(stat?.status) ?? "";
      if (!/\s2\d\d\s/u.test(` ${status} `) && status) continue;
      Object.assign(props, asNode(stat?.prop));
    }
    return [{ href, props }];
  });
}

function calendarTime(date: Date) {
  return `${date.toISOString().replace(/[-:]/gu, "").slice(0, 15)}Z`;
}

// iCloud discovery assigns the account to a numbered calendar host.
function assignedCalendarHost(server: URL, url: URL) {
  return (
    server.origin === "https://caldav.icloud.com" &&
    /^p[0-9]+-caldav\.icloud\.com$/u.test(url.hostname) &&
    !url.port
  );
}

function escapeXml(value: string) {
  return value.replace(
    /[<>&'"]/gu,
    (character) =>
      ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[character]!,
  );
}

export class CalDavClient {
  constructor(
    private readonly account: CalDavAccount,
    private readonly fetch: (input: URL, init: RequestInit) => Promise<Response>,
  ) {}

  private async principal(server: URL, signal: AbortSignal) {
    const rows = await this.propfind(
      server,
      0,
      "<d:current-user-principal/>",
      signal,
      MAX_DISCOVERY_BYTES,
    );
    for (const { props } of rows) {
      const href = asArray(asNode(props["current-user-principal"])?.href).map(text).find(Boolean);
      if (href) return new URL(href, server);
    }
    throw new CalDavProtocolError("The server did not name a CalDAV principal.");
  }

  async discoverAccount(signal: AbortSignal) {
    const server = new URL(this.account.serverUrl);
    let principalUrl: URL;
    try {
      principalUrl = await this.principal(server, signal);
    } catch (error) {
      if (server.pathname !== "/" || !(error instanceof CalDavProtocolError)) throw error;
      // Discover a service path without forwarding credentials through a redirect.
      const discovery = new URL("/.well-known/caldav", server);
      const response = await this.fetch(discovery, { method: "GET", redirect: "manual", signal });
      cancelResponseBody(response);
      const location = response.headers.get("location");
      if (!location || response.status < 300 || response.status >= 400) throw error;
      principalUrl = await this.principal(new URL(location, discovery), signal);
    }
    const home = await this.propfind(
      principalUrl,
      0,
      "<c:calendar-home-set/><c:calendar-user-address-set/>",
      signal,
      MAX_DISCOVERY_BYTES,
    );
    const homes = new Set<string>();
    const attendeeEmails = new Set<string>();
    if (this.account.username.includes("@"))
      attendeeEmails.add(this.account.username.toLowerCase());
    for (const { props } of home) {
      for (const href of asArray(asNode(props["calendar-user-address-set"])?.href).map(text)) {
        if (href && /^mailto:/iu.test(href)) attendeeEmails.add(href.slice(7).toLowerCase());
      }
      for (const href of asArray(asNode(props["calendar-home-set"])?.href).map(text)) {
        if (href) homes.add(new URL(href, principalUrl).href);
      }
    }
    if (!homes.size) throw new CalDavProtocolError("The server did not name a calendar home.");
    if (homes.size > MAX_CALENDARS) throw new CalDavProtocolError("Too many calendar homes.");
    return {
      homeUrls: [...homes],
      attendeeEmails: [...attendeeEmails],
      principal: principalUrl.href,
    };
  }

  async calendars(signal: AbortSignal): Promise<CalDavCalendar[]> {
    if (this.account.homeUrls) {
      try {
        return await this.listHomes(this.account.homeUrls, signal);
      } catch (error) {
        if (!(error instanceof MissingCollection)) throw error;
      }
    }
    return this.listHomes((await this.discoverAccount(signal)).homeUrls, signal);
  }

  private async listHomes(homes: string[], signal: AbortSignal) {
    const calendars = new Map<string, CalDavCalendar>();
    const principal = new URL(this.account.principal ?? this.account.serverUrl);
    for (const address of homes) {
      const home = new URL(address);
      const rows = await this.propfind(
        home,
        1,
        "<d:resourcetype/><d:owner/><d:displayname/><c:calendar-timezone-id/><c:calendar-timezone/><c:supported-calendar-component-set/>",
        signal,
        MAX_DISCOVERY_BYTES,
      );

      for (const { href, props } of rows) {
        // A 207 can carry a failed property lookup for only one collection.
        if (!("resourcetype" in props))
          throw new CalDavProtocolError("Incomplete calendar discovery.");
        const types = asNode(props.resourcetype);
        if (!types || !("calendar" in types)) continue;
        const components = asArray(asNode(props["supported-calendar-component-set"])?.comp);
        // Without the property, a calendar accepts every component type.
        const names = components.map((component) =>
          String(asNode(component)?.["@_name"] ?? "").toUpperCase(),
        );
        if (components.length && !names.includes("VEVENT")) continue;
        // Each request goes through the same address checks, wherever the server points.
        const url = new URL(href, home);
        const timeZone =
          text(props["calendar-timezone-id"]) ??
          text(props["calendar-timezone"])?.match(/^TZID:([^\r\n]+)/mu)?.[1];
        const owners = asArray(asNode(props.owner)?.href);
        const owner = owners.length === 1 ? text(owners[0]) : undefined;
        const base =
          owner?.startsWith("/") && assignedCalendarHost(principal, home) ? principal : home;
        calendars.set(url.href, {
          url: url.href,
          name: text(props.displayname) ?? "",
          timeZone,
          owner: owner ? URL.parse(owner, base)?.href : undefined,
        });
        if (calendars.size > MAX_CALENDARS)
          throw new CalDavProtocolError("Too many calendars to read safely.");
      }
    }
    return [...calendars.values()];
  }

  /** Calendar objects with an instance in the window; recurring ones come back whole. */
  async events(
    calendarUrl: string,
    window: { from: Date; through: Date },
    signal: AbortSignal,
  ): Promise<CalDavObject[]> {
    const url = new URL(calendarUrl);
    const body = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:time-range start="${escapeXml(calendarTime(window.from))}" end="${escapeXml(calendarTime(window.through))}"/>
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;
    const rows = multistatus(await this.request(url, "REPORT", 1, body, signal, MAX_REPORT_BYTES));
    return rows.map(({ href, props }) => {
      const data = text(props["calendar-data"]);
      if (!data) throw new CalDavProtocolError("Incomplete calendar report.");
      return { url: new URL(href, url).href, data, etag: text(props.getetag) };
    });
  }

  /** One calendar object, or null once it is gone. */
  async object(objectUrl: string, signal: AbortSignal): Promise<string | null> {
    const response = await this.send(new URL(objectUrl), "GET", undefined, undefined, signal);
    if (response.status === 404 || response.status === 410) {
      cancelResponseBody(response);
      return null;
    }
    return this.read(response, MAX_OBJECT_BYTES);
  }

  private async propfind(
    url: URL,
    depth: 0 | 1,
    props: string,
    signal: AbortSignal,
    maxBytes: number,
  ) {
    const body = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>${props}</d:prop></d:propfind>`;
    return multistatus(await this.request(url, "PROPFIND", depth, body, signal, maxBytes));
  }

  private async request(
    url: URL,
    method: string,
    depth: 0 | 1,
    body: string,
    signal: AbortSignal,
    maxBytes: number,
  ) {
    return this.read(await this.send(url, method, depth, body, signal), maxBytes);
  }

  private send(
    url: URL,
    method: string,
    depth: 0 | 1 | undefined,
    body: string | undefined,
    signal: AbortSignal,
  ) {
    if (url.protocol !== "https:" || url.username || url.password) {
      throw new CalDavProtocolError("Calendar addresses must use HTTPS.");
    }
    const server = new URL(this.account.serverUrl);
    if (url.origin !== server.origin && !assignedCalendarHost(server, url)) {
      throw new CalDavProtocolError(
        "The calendar server requested credentials for another origin.",
      );
    }
    const credentials = Buffer.from(`${this.account.username}:${this.account.password}`).toString(
      "base64",
    );
    return this.fetch(url, {
      method,
      headers: {
        Authorization: `Basic ${credentials}`,
        ...(depth === undefined ? {} : { Depth: String(depth) }),
        ...(body === undefined
          ? { Accept: "text/calendar" }
          : { "Content-Type": "application/xml; charset=utf-8" }),
      },
      body,
      redirect: "manual",
      signal,
    });
  }

  private async read(response: Response, maxBytes: number) {
    if (response.status === 401) {
      cancelResponseBody(response);
      throw new CalDavAuthError();
    }
    if (!response.ok) {
      cancelResponseBody(response);
      if ([301, 302, 307, 308, 404, 410].includes(response.status))
        throw new MissingCollection("Calendar collection moved or disappeared.");
      if ([405, 501].includes(response.status))
        throw new CalDavProtocolError("Invalid calendar endpoint.");
      throw new Error(`Calendar server returned HTTP ${response.status}.`);
    }
    const { text: body, truncated } = await readBoundedText(response, maxBytes);
    if (truncated) throw new CalDavProtocolError("The calendar server returned too much data.");
    return body;
  }
}
