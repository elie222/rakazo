import { useMemo } from "react";
import { encode } from "uqr";

/** Crisp monochrome QR code with an explicit light quiet zone so cameras scan reliably in both themes. */
export function QrCode({
  value,
  label,
  size = 128,
}: {
  value: string;
  label: string;
  size?: number;
}) {
  const qr = useMemo(() => {
    const { size: modules, data } = encode(value, { ecc: "M", border: 4 });
    const parts: string[] = [];
    for (let y = 0; y < data.length; y++) {
      const row = data[y];
      if (!row) continue;
      for (let x = 0; x < row.length; x++) {
        if (row[x]) parts.push(`M${x} ${y}h1v1h-1z`);
      }
    }
    return { modules, path: parts.join("") };
  }, [value]);

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${qr.modules} ${qr.modules}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label={label}
      className="shrink-0 rounded-lg bg-white text-black"
    >
      <rect width={qr.modules} height={qr.modules} fill="white" />
      <path d={qr.path} fill="currentColor" />
    </svg>
  );
}
