import { defaultUrlTransform } from "react-markdown"

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

function readDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      typeof reader.result === "string"
        ? resolve(reader.result)
        : reject(new Error("图片读取失败，请重新选择。"));
    reader.onerror = () => reject(new Error("图片读取失败，请重新选择。"));
    reader.readAsDataURL(blob);
  });
}

export async function prepareImage(file: File): Promise<string> {
  if (!IMAGE_TYPES.has(file.type))
    throw new Error("仅支持 PNG、JPEG、WebP 和 GIF 图片。");
  if (file.size > MAX_IMAGE_BYTES)
    throw new Error(`「${file.name}」超过 8 MB，请选择较小的图片。`);
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const header = String.fromCharCode(...bytes);
  const valid =
    file.type === "image/png"
      ? bytes[0] === 137 && header.slice(1, 4) === "PNG"
      : file.type === "image/jpeg"
        ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
        : file.type === "image/gif"
          ? header.startsWith("GIF87a") || header.startsWith("GIF89a")
          : header.startsWith("RIFF") && header.slice(8, 12) === "WEBP";
  if (!valid)
    throw new Error(
      `「${file.name}」不是有效的 ${file.type.split("/")[1].toUpperCase()} 图片。`,
    );
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = objectUrl;
    try {
      await image.decode();
    } catch {
      throw new Error(`无法打开「${file.name}」，请检查图片是否损坏。`);
    }
    if (file.type === "image/gif") return readDataUrl(file);
    const scale = Math.min(
      1,
      1600 / Math.max(image.naturalWidth, image.naturalHeight),
    );
    if (scale === 1 && file.size < 350 * 1024) return readDataUrl(file);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d");
    if (!context)
      throw new Error("当前浏览器无法处理图片，请换一张较小的图片。");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const format = file.type === "image/jpeg" ? "image/jpeg" : "image/webp";
    const compressed = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (blob) =>
          blob
            ? resolve(blob)
            : reject(new Error("图片压缩失败，请重新选择。")),
        format,
        0.86,
      ),
    );
    return readDataUrl(
      scale === 1 && compressed.size >= file.size ? file : compressed,
    );
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

// Store attachments as standard Markdown reference definitions. Keep their bytes
// outside the writing area, so selecting or editing prose stays responsive.
const attachmentFooter = /(?:\n\n\[knowledge-image-[a-f\d-]{36}\]: data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*)+$/i

export function readKnowledgeImages(markdown: string) {
  const footer = markdown.match(attachmentFooter)
  const images = new Map<string, string>()
  for (const line of footer?.[0].trim().split("\n\n") ?? []) {
    const separator = line.indexOf("]: ")
    images.set(line.slice(1, separator), line.slice(separator + 3))
  }
  return images
}

export function writeKnowledgeAnswer(text: string, images: Map<string, string>) {
  let markdown = text
  for (const [id, url] of images) {
    if (text.includes(`][${id}]`)) markdown += `\n\n[${id}]: ${url}`
  }
  return markdown
}

export function knowledgeImageUrl(url: string) {
  if (!url) return ""
  if (/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(url)) return url
  return defaultUrlTransform(url)
}
