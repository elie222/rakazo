import { describe, expect, it } from "vitest";
import { applyGradlePerf } from "./with-android-gradle-perf.js";

describe("with-android-gradle-perf", () => {
  it("enables Gradle caching and parallelism and raises MaxMetaspaceSize to 1g", () => {
    const props = [
      {
        type: "property",
        key: "org.gradle.jvmargs",
        value: "-Xmx2048m -XX:MaxMetaspaceSize=512m",
      },
    ];
    applyGradlePerf(props);
    expect(props).toEqual([
      {
        type: "property",
        key: "org.gradle.jvmargs",
        value: "-Xmx2048m -XX:MaxMetaspaceSize=1g",
      },
      { type: "property", key: "org.gradle.caching", value: "true" },
      { type: "property", key: "org.gradle.parallel", value: "true" },
    ]);
  });

  it("updates existing caching/parallelism entries instead of duplicating them", () => {
    const props = [
      { type: "property", key: "org.gradle.caching", value: "false" },
      { type: "property", key: "org.gradle.parallel", value: "false" },
    ];
    applyGradlePerf(props);
    expect(props).toEqual([
      { type: "property", key: "org.gradle.caching", value: "true" },
      { type: "property", key: "org.gradle.parallel", value: "true" },
    ]);
  });
});
