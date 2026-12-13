const OPERATOR_CHAT_SUBMIT_RESULT = "octopus.operator-chat.submit.v1";
const OPERATOR_CHAT_SUBMIT_ERROR_MESSAGE = "Couldn't send your message. Try again.";
const { nativeStorageFailure, STORAGE_BLOCKED_MESSAGE } = require("./storageHealth.cjs");

function operatorChatSubmitSuccess(value) {
  return {
    contract: OPERATOR_CHAT_SUBMIT_RESULT,
    ok: true,
    value,
  };
}

function operatorChatSubmitFailure(error, { submissionStarted = true } = {}) {
  const deferred = error?.code === "operator_input_revision_deferred" && error.deliveryState === "not_sent";
  const contractMismatch = error?.code === "operator_chat_client_contract_mismatch";
  const storageBlocked = nativeStorageFailure(error) || error?.code === "home_storage_blocked";
  return {
    contract: OPERATOR_CHAT_SUBMIT_RESULT,
    ok: false,
    error: {
      code: storageBlocked ? "home_storage_blocked" : contractMismatch ? "chat_package_repair_required"
        : deferred ? "operator_input_revision_deferred" : "message_send_failed",
      message: storageBlocked
        ? nativeStorageFailure(error) ? STORAGE_BLOCKED_MESSAGE : error.message
        : contractMismatch
        ? "Octopus Home chat package needs repair before sending."
        : deferred ? "Your message wasn't sent. Wait for the current work to finish, then try again."
        : OPERATOR_CHAT_SUBMIT_ERROR_MESSAGE,
      retryable: !contractMismatch && !storageBlocked,
      deliveryState: !submissionStarted || error?.deliveryState === "not_sent" ? "not_sent" : "unknown",
    },
  };
}

function operatorChatSubmitDiagnostic(error) {
  return {
    code: typeof error?.code === "string" ? error.code.slice(0, 160) : "",
    message: String(error?.message || error || "Unknown operator chat submit failure").slice(0, 8_000),
    name: typeof error?.name === "string" ? error.name.slice(0, 160) : "Error",
    stack: typeof error?.stack === "string" ? error.stack.slice(0, 8_000) : "",
  };
}

module.exports = {
  OPERATOR_CHAT_SUBMIT_ERROR_MESSAGE,
  operatorChatSubmitDiagnostic,
  operatorChatSubmitFailure,
  operatorChatSubmitSuccess,
};
