import type { OctopusMediaAccess } from "./electron";

export type CaptureDevice = "microphone" | "camera";
export type MediaSettingsPage = CaptureDevice | "sound" | "notifications";

export class MediaAccessError extends Error {
  constructor(readonly title: string, readonly guidance: string, readonly settings?: MediaSettingsPage) {
    super(`${title} ${guidance}`);
  }
}

export async function mediaPermission(device: CaptureDevice, request: boolean): Promise<OctopusMediaAccess> {
  const transport = window.octopusTransport;
  if (!transport) return { granted: false, status: "browser-managed" };
  if (device === "camera") return request ? transport.requestCameraAccess() : transport.cameraAccessStatus();
  return request ? transport.requestMicrophoneAccess() : transport.microphoneAccessStatus();
}

export function canRequestCapture(permission: OctopusMediaAccess) {
  return permission.granted || permission.status === "browser-managed";
}

export function mediaPermissionError(device: CaptureDevice, status: string) {
  const platform = window.octopusTransport?.platform;
  const name = device === "camera" ? "Camera" : "Microphone";
  if (status === "restricted") {
    return new MediaAccessError(`${name} access is restricted.`, `Ask your administrator to allow access to the ${device}.`);
  }
  const title = status === "denied" ? `${name} access is blocked.` : `Octopus couldn't confirm ${device} access.`;
  if (platform === "win32") {
    return new MediaAccessError(title, `In Windows Settings, turn on ${device} access for this device, apps and desktop apps.`, device);
  }
  if (platform === "darwin") {
    return new MediaAccessError(title, `Allow Octopus in System Settings → Privacy & Security → ${name}, then quit and reopen Octopus.`, device);
  }
  return new MediaAccessError(title, `Allow ${device} access in your browser and try again.`);
}

export function missingDeviceError(device: CaptureDevice) {
  const title = `No ${device} is available.`;
  if (device === "microphone" && window.octopusTransport?.platform === "win32") {
    return new MediaAccessError(title, "Check the input in Windows Sound settings. If you use Remote Desktop, share your local microphone and reconnect.", "sound");
  }
  return new MediaAccessError(title, `Connect a ${device} and try again.`);
}

export function mediaCaptureError(device: CaptureDevice, failure: unknown): Error {
  const name = failure instanceof Error || failure instanceof DOMException ? failure.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return mediaPermissionError(device, "denied");
  if (name === "NotFoundError" || name === "DevicesNotFoundError") return missingDeviceError(device);
  if (name === "OverconstrainedError" || name === "ConstraintNotSatisfiedError") {
    return new MediaAccessError(`The selected ${device} is unavailable.`, device === "microphone"
      ? "Choose another microphone in Octopus Settings → Voice."
      : "Choose another camera in Octopus Settings → Gestures.");
  }
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") {
    return new MediaAccessError(`Octopus couldn't start the ${device}.`, `Check the connection and close other apps using the ${device}.`,
      device === "microphone" && window.octopusTransport?.platform === "win32" ? "sound" : undefined);
  }
  return failure instanceof Error ? failure : new Error(`Octopus couldn't start the ${device}.`);
}

export async function captureMicrophone(deviceId: string, use: "voice" | "dictation", current: () => boolean) {
  const permission = await mediaPermission("microphone", true);
  if (!current()) throw new DOMException("Microphone request cancelled.", "AbortError");
  if (!canRequestCapture(permission)) throw mediaPermissionError("microphone", permission.status);
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        ...(deviceId && deviceId !== "default" ? { deviceId: { exact: deviceId } } : {}),
        ...(use === "voice" ? { autoGainControl: true, echoCancellation: true, noiseSuppression: true } : {}),
      },
    });
  } catch (failure) {
    throw mediaCaptureError("microphone", failure);
  }
}
