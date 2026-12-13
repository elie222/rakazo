import { describe, expect, it } from "vitest";
import {
  parseSavedServerHeaders,
  parseServerHeaders,
  serverHeaderRowsProblem,
  serverHeadersFromRows,
  serverRequestWithHeaders,
} from "./server-headers.js";

describe("server request headers", () => {
  it("keeps access proxy credentials and ignores blank rows", () => {
    expect(
      serverHeadersFromRows([
        { name: " CF-Access-Client-Id ", value: "id.access" },
        { name: "CF-Access-Client-Secret", value: "secret" },
        { name: "", value: "" },
      ]),
    ).toEqual({ "CF-Access-Client-Id": "id.access", "CF-Access-Client-Secret": "secret" });
    expect(serverHeadersFromRows([])).toEqual({});
  });

  it("refuses headers Rakazo or the transport own, without echoing values", () => {
    for (const name of ["Authorization", "Cookie", "Origin", "X-Rakazo-Space-Id", "Host"]) {
      expect(() => serverHeadersFromRows([{ name, value: "secret" }])).toThrow(
        /^Invalid custom headers$/,
      );
    }
    expect(() => serverHeadersFromRows([{ name: "x-a", value: "" }])).toThrow(
      /^Invalid custom headers$/,
    );
  });

  it("rejects injection, duplicate names, reserved prefixes and oversized inputs", () => {
    for (const name of ["a:b", "a b", "pRoXy-Test", "sEc-Test", "oRiGiN", "x-RAKAZO-test"]) {
      expect(parseServerHeaders({ [name]: "secret" })).toBeNull();
    }
    for (const value of ["a\r", "a\n", "a\0", "a\t", "a\x7f", "a".repeat(1025)]) {
      expect(parseServerHeaders({ "x-test": value })).toBeNull();
    }
    expect(parseServerHeaders({ "x-a": "1", "X-A": "2" })).toBeNull();
    expect(
      parseServerHeaders(Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`x-${i}`, "v"]))),
    ).toBeNull();
  });

  it("drops a damaged saved value", () => {
    expect(parseServerHeaders({ "x-a": "1" })).toEqual({ "x-a": "1" });
    expect(parseServerHeaders({ origin: "rakazo://" })).toBeNull();
    expect(parseServerHeaders("x-a: 1")).toBeNull();
    expect(parseServerHeaders({ "x-a": "line\nbreak" })).toBeNull();
  });

  it("names the first row a form cannot save", () => {
    expect(
      serverHeaderRowsProblem([{ name: "CF-Access-Client-Id", value: "id.access" }]),
    ).toBeNull();
    expect(
      serverHeaderRowsProblem([
        { name: "CF-Access-Client-Id", value: "id.access" },
        { name: "a:b", value: "secret" },
      ]),
    ).toEqual({ row: 1, field: "syntax" });
    expect(serverHeaderRowsProblem([{ name: "x-test", value: "a\nb" }])).toEqual({
      row: 0,
      field: "value",
    });
    expect(serverHeaderRowsProblem([{ name: "x-test", value: "a\x7f" }])).toEqual({
      row: 0,
      field: "value",
    });
    expect(
      serverHeaderRowsProblem([
        { name: "x-a", value: "1" },
        { name: "X-A", value: "2" },
      ]),
    ).toEqual({ row: 1, field: "duplicate" });
    expect(
      serverHeaderRowsProblem(
        Array.from({ length: 9 }, (_, i) => ({ name: `x-${i}`, value: "v" })),
      ),
    ).toEqual({ row: -1, field: "rows" });
  });

  it("refuses a saved name the request already owns", () => {
    expect(serverHeaderRowsProblem([{ name: "x-forwarded-for", value: "1" }])).toEqual({
      row: 0,
      field: "name",
    });
    expect(serverHeaderRowsProblem([{ name: "authorization", value: "Bearer x" }])).toEqual({
      row: 0,
      field: "name",
    });
    expect(
      serverHeaderRowsProblem([{ name: "CF-Access-Client-Secret", value: "secret" }]),
    ).toBeNull();
  });
});

describe("a server's saved headers", () => {
  const ACCESS = { "CF-Access-Client-Id": "id.access", "CF-Access-Client-Secret": "secret" };
  const ORIGIN = "https://app.example.test";
  const saved = { origin: ORIGIN, headers: ACCESS };

  it("reach the origin they were saved for, and no other", () => {
    expect(serverRequestWithHeaders(saved, `${ORIGIN}/rpc/me`)).toEqual({
      headers: ACCESS,
      redirect: "error",
    });
    for (const url of [
      "https://app.example.test:8443/rpc/me",
      "http://app.example.test/rpc/me",
      "https://app.example.test.evil/rpc/me",
      "https://other.example.test/rpc/me",
      "not a url",
    ]) {
      expect(serverRequestWithHeaders(saved, url)).toEqual({ headers: {}, redirect: null });
    }
    expect(serverRequestWithHeaders(null, `${ORIGIN}/rpc/me`)).toEqual({
      headers: {},
      redirect: null,
    });
  });

  it("refuse a redirect only when they are attached", () => {
    expect(serverRequestWithHeaders({ origin: ORIGIN, headers: {} }, `${ORIGIN}/rpc/me`)).toEqual({
      headers: {},
      redirect: null,
    });
  });

  it("are dropped when the saved value is damaged", () => {
    expect(parseSavedServerHeaders(saved)).toEqual(saved);
    for (const damaged of [
      null,
      `${ORIGIN}/rpc`,
      { headers: ACCESS },
      { origin: "app.example.test", headers: ACCESS },
      { origin: `${ORIGIN}/`, headers: ACCESS },
      { origin: "rakazo://app", headers: ACCESS },
      { origin: ORIGIN, headers: {} },
      { origin: ORIGIN, headers: { origin: "rakazo://" } },
      { origin: ORIGIN, headers: { "x-a": "line\nbreak" } },
      { origin: ORIGIN, headers: "x-a: 1" },
    ]) {
      expect(parseSavedServerHeaders(damaged)).toBeNull();
    }
  });
});
