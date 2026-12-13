export type OperatorChatSubmitResult<T> = {
  contract: "octopus.operator-chat.submit.v1";
} & ({ ok: true; value: T } | {
  ok: false;
  error: { message: string; code: string; retryable: boolean; deliveryState: "not_sent" | "unknown" };
});

export function unwrapOperatorChatSubmitResult<T>(result: OperatorChatSubmitResult<T>): T {
  const valid = result?.contract === "octopus.operator-chat.submit.v1";
  if (valid && result.ok === true) return result.value;
  const failure = valid && result.ok === false ? result.error : undefined;
  const message = typeof failure?.message === "string" && failure.message.trim()
    ? failure.message : "Couldn't send your message. Try again.";
  throw Object.assign(new Error(message), {
    name: "OctopusChatSubmitError",
    code: typeof failure?.code === "string" ? failure.code : "message_send_failed",
    retryable: failure?.retryable === true,
    deliveryState: failure?.deliveryState === "not_sent" ? "not_sent" : "unknown",
  });
}
