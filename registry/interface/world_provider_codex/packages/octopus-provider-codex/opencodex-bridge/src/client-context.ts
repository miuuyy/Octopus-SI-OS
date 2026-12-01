import type { OcxMessage } from "../node_modules/@bitkyc08/opencodex/src/types.ts";

const BLOCK = /^<(octopus_[^\s<>]+)>[\s\S]*<\/\1>$/;

function block(message: OcxMessage): { name: string; text: string } | undefined {
  if (message.role !== "developer") return undefined;
  const text = typeof message.content === "string"
    ? message.content
    : message.content.map(part => (part.type === "text" ? part.text : "")).join("");
  const name = BLOCK.exec(text.trim())?.[1];
  return name === undefined ? undefined : { name, text };
}

export function contextBlocks(messages: OcxMessage[]): Map<string, string> {
  const blocks = new Map<string, string>();
  for (const message of messages) {
    const found = block(message);
    if (found) blocks.set(found.name, found.text);
  }
  return blocks;
}

export function withoutContextBlocks(messages: OcxMessage[]): OcxMessage[] {
  return messages.filter(message => !block(message));
}

export function currentContext(messages: OcxMessage[]): OcxMessage[] {
  const blocks = contextBlocks(messages);
  return messages.flatMap(message => {
    const found = block(message);
    if (!found) return [message];
    const text = blocks.get(found.name);
    blocks.delete(found.name);
    return text === undefined ? [] : [{ ...message, content: text } as OcxMessage];
  });
}
