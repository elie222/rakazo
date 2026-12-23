import { describe, expect, it } from "vitest";
import { majorityDirection } from "./text-direction";

describe("majorityDirection", () => {
  it("pins rtl when RTL letters outnumber other letters, even behind a Latin label", () => {
    expect(majorityDirection("OTG لينك الليكدإن اللي بعته باسم مش RiwaQ والفورم طالب تحديداً")).toBe(
      "rtl",
    );
    expect(majorityDirection("مرحبا API")).toBe("rtl");
    expect(majorityDirection("שלום עולם hi")).toBe("rtl");
  });

  it("keeps auto for LTR-majority, tied, and letterless text", () => {
    expect(majorityDirection("English intro.")).toBe("auto");
    expect(majorityDirection("Hello مرحبا")).toBe("auto");
    expect(majorityDirection("123 !")).toBe("auto");
    expect(majorityDirection("")).toBe("auto");
  });

  it("does not let Arabic digits outvote Latin letters", () => {
    expect(majorityDirection("Total: ١٢٣٤٥٦")).toBe("auto");
  });
});
