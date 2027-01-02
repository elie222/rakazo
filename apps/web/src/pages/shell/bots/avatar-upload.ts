export function createAvatarUpload() {
  let current: FileReader | undefined;
  function processImageFile(file: File, publish: (value: string) => void, fail: () => void) {
    if (!file.type.startsWith("image/")) {
      current = undefined;
      fail();
      return;
    }
    const reader = new FileReader();
    current = reader;
    const report = () => {
      if (current !== reader) return;
      current = undefined;
      fail();
    };
    reader.onerror = report;
    reader.onload = (event) => {
      if (current !== reader) return;
      const src = event.target?.result as string;
      if (!src) return;
      const img = new Image();
      img.onload = () => {
        if (current !== reader) return;
        current = undefined;
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d");
        const targetSize = 256;
        canvas.width = targetSize;
        canvas.height = targetSize;
        if (!ctx) return;

        ctx.beginPath();
        ctx.arc(targetSize / 2, targetSize / 2, targetSize / 2, 0, Math.PI * 2);
        ctx.clip();

        const minDim = Math.min(img.width, img.height);
        const sx = (img.width - minDim) / 2;
        const sy = (img.height - minDim) / 2;
        ctx.drawImage(img, sx, sy, minDim, minDim, 0, 0, targetSize, targetSize);

        publish(canvas.toDataURL("image/webp", 0.9));
      };
      img.onerror = report;
      img.src = src;
    };
    reader.readAsDataURL(file);
  }

  return {
    processImageFile,
    cancel: () => {
      current = undefined;
    },
  };
}
