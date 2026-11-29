import { useEffect, useState, type CSSProperties } from "react";
import { holdLoadingClock, loadingElapsedMs } from "./loadingClock";

const OCTOPUS_LOGO_URL = "./octopus-logo.png";

export function OctopusLoadingLogo({ size = 56 }: { size?: number }) {
  const [elapsed] = useState(loadingElapsedMs);
  useEffect(holdLoadingClock, []);
  const maskImage = `url(${OCTOPUS_LOGO_URL})`;
  return (
    <span
      aria-hidden="true"
      className="octopus-loading-logo relative inline-flex shrink-0 items-center justify-center"
      style={{
        animationDelay: `${Math.round(60 - elapsed)}ms`,
        height: size,
        width: size,
      }}
    >
      <img
        alt=""
        decoding="sync"
        className="octopus-loading-logo-base size-full"
        draggable={false}
        src={OCTOPUS_LOGO_URL}
      />
      <span
        className="octopus-loading-logo-overlay pointer-events-none absolute inset-0"
        style={{
          animationDelay: `${-Math.round(elapsed)}ms`,
          WebkitMaskImage: maskImage,
          WebkitMaskPosition: "center",
          WebkitMaskRepeat: "no-repeat",
          WebkitMaskSize: "contain",
          maskImage,
          maskPosition: "center",
          maskRepeat: "no-repeat",
          maskSize: "contain",
        } as CSSProperties}
      />
    </span>
  );
}

export function OctopusLoadingState({
  className = "",
  label,
}: {
  className?: string;
  label: string;
}) {
  return (
    <div
      aria-busy="true"
      aria-label={label}
      className={className || undefined}
      role="status"
    >
      <OctopusLoadingLogo />
    </div>
  );
}
