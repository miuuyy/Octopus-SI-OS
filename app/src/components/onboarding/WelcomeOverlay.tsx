import { useEffect, useMemo, useRef, useState } from "react";
import { OctopusDotCloud } from "./OctopusDotCloud";
import { MorphVideoDotCloud } from "./MorphVideoDotCloud";
import { Glyph, type GlyphName } from "../IconGlyphs";
import { readWelcomeProgress, saveWelcomeProgress } from "../../onboarding/onboardingStorage";
import { useTranslate } from "../../i18n/I18nProvider";
import type { MessageKey } from "../../i18n/catalog";

type Props = {
  visitCount: number;
  onComplete: () => void;
};

type StepKind = "hero" | "manifesto" | "primitives" | "preview";

type Step = {
  kind: StepKind;
  ctaKey: MessageKey;
};

const welcomeSteps: Step[] = [
  { kind: "hero", ctaKey: "onboarding.welcome.ctaGetStarted" },
  { kind: "preview", ctaKey: "onboarding.welcome.ctaAgreeContinue" },
  { kind: "manifesto", ctaKey: "onboarding.welcome.ctaContinue" },
  { kind: "primitives", ctaKey: "onboarding.welcome.ctaContinue" },
];

const primitives: Array<{ glyph: GlyphName; nameKey: MessageKey; copyKey: MessageKey }> = [
  { glyph: "interfaces", nameKey: "onboarding.welcome.primitiveInterfacesName", copyKey: "onboarding.welcome.primitiveInterfacesCopy" },
  { glyph: "ee", nameKey: "onboarding.welcome.primitiveWorkerEnvironmentsName", copyKey: "onboarding.welcome.primitiveWorkerEnvironmentsCopy" },
  { glyph: "sites", nameKey: "onboarding.welcome.primitiveArtifactsName", copyKey: "onboarding.welcome.primitiveArtifactsCopy" },
  { glyph: "binding", nameKey: "onboarding.welcome.primitivePolicyBindingsName", copyKey: "onboarding.welcome.primitivePolicyBindingsCopy" },
  { glyph: "topology", nameKey: "onboarding.welcome.primitiveGoalsRunsName", copyKey: "onboarding.welcome.primitiveGoalsRunsCopy" },
  { glyph: "descriptor", nameKey: "onboarding.welcome.primitiveDescriptorsName", copyKey: "onboarding.welcome.primitiveDescriptorsCopy" },
];

const HERO_SRC = "./octopus-providers.png";
const GITHUB_URL = "https://github.com/miuuyy/Octopus-SI-OS";
const X_URL = "https://x.com/miu21590";
const DOCS_URL = "https://github.com/miuuyy/Octopus-SI-OS#readme";

type IdeaTheme = { headingKey: MessageKey; bodyKey: MessageKey; src: string };

const SHELL_MARK_SRC = "./mark-shell.png";
const SHELL_MARK_VIDEO_SRC = "./mark-shell.mp4";

const IDEA_THEMES: IdeaTheme[] = [
  {
    headingKey: "onboarding.welcome.idea1Heading",
    bodyKey: "onboarding.welcome.idea1Body",
    src: "./onboarding/artifact-protocol.png",
  },
  {
    headingKey: "onboarding.welcome.idea2Heading",
    bodyKey: "onboarding.welcome.idea2Body",
    src: "./onboarding/descriptor-evolution.png",
  },
  {
    headingKey: "onboarding.welcome.idea3Heading",
    bodyKey: "onboarding.welcome.idea3Body",
    src: "./onboarding/worker-environment.png",
  },
  {
    headingKey: "onboarding.welcome.idea4Heading",
    bodyKey: "onboarding.welcome.idea4Body",
    src: "./onboarding/verified-mark.png",
  },
  {
    headingKey: "onboarding.welcome.idea5Heading",
    bodyKey: "onboarding.welcome.idea5Body",
    src: "./onboarding/policy-formation.png",
  },
  {
    headingKey: "onboarding.welcome.idea6Heading",
    bodyKey: "onboarding.welcome.idea6Body",
    src: "./onboarding/artifact-ledger.png",
  },
  {
    headingKey: "onboarding.welcome.idea7Heading",
    bodyKey: "onboarding.welcome.idea7Body",
    src: SHELL_MARK_SRC,
  },
];

const IDEA_SRCS = IDEA_THEMES.map((theme) => theme.src);

export function WelcomeOverlay({ visitCount, onComplete }: Props) {
  const t = useTranslate();
  const [savedProgress] = useState(readWelcomeProgress);
  const [stepIndex, setStepIndex] = useState(savedProgress.step);
  const [heroAssembled, setHeroAssembled] = useState(savedProgress.heroSeen);
  const replayKey = useRef(0);
  const steps = useMemo(() => welcomeSteps, []);
  const step = steps[stepIndex];
  const isHero = step.kind === "hero";
  const isFirst = stepIndex === 0;
  const isLast = stepIndex === steps.length - 1;
  const footerHidden = isHero && !heroAssembled;

  useEffect(() => {
    saveWelcomeProgress({ step: stepIndex, heroSeen: true });
  }, [stepIndex]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (event.key === "Enter") {
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest("button, a, input, textarea, select, [role='button'], [role='link']")) return;
        event.preventDefault();
        advance();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        advance();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        back();
      } else if (event.key === "Escape" && !isLast) {
        event.preventDefault();
        onComplete();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  function goTo(index: number) {
    if (steps[index].kind === "hero") {
      replayKey.current += 1;
      setHeroAssembled(false);
    }
    setStepIndex(index);
  }

  function advance() {
    if (stepIndex < steps.length - 1) {
      goTo(stepIndex + 1);
      return;
    }
    onComplete();
  }

  function back() {
    if (stepIndex > 0) goTo(stepIndex - 1);
  }

  return (
    <main className="welcome" data-visit-count={visitCount} data-step={step.kind} aria-labelledby="welcome-title">
      <header className="welcome-top">
        <div className="welcome-brand">
          <img className="welcome-brand-mark" src="./octopus-logo.png" alt="" />
          <span className="welcome-brand-name">Octopus&nbsp;OS</span>
        </div>
        {!isLast ? (
          <button className="welcome-skip" type="button" onClick={onComplete}>
            {t("onboarding.welcome.skip")}
          </button>
        ) : (
          <span className="welcome-skip welcome-skip-spacer" aria-hidden="true" />
        )}
      </header>

      {isHero ? (
        <HeroStage
          assembled={heroAssembled}
          onAssembled={() => setHeroAssembled(true)}
          replayKey={replayKey.current}
          skipReveal={savedProgress.heroSeen}
        />
      ) : (
        <div className="welcome-stage" key={stepIndex} data-kind={step.kind}>
          {step.kind === "manifesto" ? <IdeaStep /> : null}
          {step.kind === "primitives" ? <PrimitivesStep /> : null}
          {step.kind === "preview" ? <PreviewStep /> : null}
        </div>
      )}

      <footer className="welcome-footer" data-hidden={footerHidden ? "true" : "false"}>
        <div className="welcome-footer-side welcome-footer-left">
          {!isFirst ? (
            <button className="welcome-back" type="button" onClick={back}>
              {t("onboarding.welcome.back")}
            </button>
          ) : null}
        </div>
        <div className="welcome-step-count" aria-hidden="true">
          <span className="welcome-step-now">{String(stepIndex + 1).padStart(2, "0")}</span>
          <span className="welcome-step-sep">/</span>
          <span className="welcome-step-total">{String(steps.length).padStart(2, "0")}</span>
        </div>
        <div className="welcome-footer-side welcome-footer-right">
          <button className="welcome-next" type="button" onClick={advance}>
            {t(step.ctaKey)}
          </button>
        </div>
      </footer>
    </main>
  );
}

function HeroStage({
  assembled,
  onAssembled,
  replayKey,
  skipReveal,
}: {
  assembled: boolean;
  onAssembled: () => void;
  replayKey: number;
  skipReveal: boolean;
}) {
  const t = useTranslate();
  return (
    <div className="welcome-hero-stage">
      <div className="welcome-hero-bg">
        <OctopusDotCloud src={HERO_SRC} framing="bottom" onAssembled={onAssembled} replayKey={replayKey} skipReveal={skipReveal} />
        <div className="welcome-hero-veil" aria-hidden="true" />
      </div>
      <div className={`welcome-hero-copy${assembled ? " is-in" : ""}`}>
        <span className="welcome-tag">{t("onboarding.welcome.tagResearchPreview")}</span>
        <h1 id="welcome-title" className="welcome-title welcome-title-hero">
          {t("onboarding.welcome.titleWelcome")}
        </h1>
        <p className="welcome-body welcome-hero-body">
          {t("onboarding.welcome.heroBody")}
        </p>
      </div>
    </div>
  );
}

function IdeaStep() {
  const t = useTranslate();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const progressRef = useRef(0);
  const sectionIndexRef = useRef(0);
  const wheelDeltaRef = useRef(0);
  const wheelLockedRef = useRef(false);
  const wheelResetTimerRef = useRef<number | null>(null);
  const wheelUnlockTimerRef = useRef<number | null>(null);

  function computeProgress() {
    const el = scrollRef.current;
    if (!el) return;
    const sections = Array.from(el.querySelectorAll<HTMLElement>(".welcome-idea-section"));
    if (sections.length > 0) {
      const progress = Math.max(0, Math.min(sections.length - 1, el.scrollTop / Math.max(1, el.clientHeight)));
      progressRef.current = progress;
      sectionIndexRef.current = Math.round(progress);
    }
  }

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      event.preventDefault();
      if (wheelUnlockTimerRef.current != null) window.clearTimeout(wheelUnlockTimerRef.current);
      wheelUnlockTimerRef.current = window.setTimeout(() => {
        wheelLockedRef.current = false;
      }, 260);
      if (wheelLockedRef.current) return;
      wheelDeltaRef.current += event.deltaY;
      if (wheelResetTimerRef.current != null) window.clearTimeout(wheelResetTimerRef.current);
      wheelResetTimerRef.current = window.setTimeout(() => {
        wheelDeltaRef.current = 0;
      }, 140);
      if (Math.abs(wheelDeltaRef.current) < 28) return;
      const sections = Array.from(el.querySelectorAll<HTMLElement>(".welcome-idea-section"));
      const direction = wheelDeltaRef.current > 0 ? 1 : -1;
      const nextIndex = Math.max(0, Math.min(sections.length - 1, sectionIndexRef.current + direction));
      wheelDeltaRef.current = 0;
      if (nextIndex === sectionIndexRef.current) return;
      sectionIndexRef.current = nextIndex;
      wheelLockedRef.current = true;
      el.scrollTo({ top: nextIndex * el.clientHeight, behavior: "smooth" });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    computeProgress();
    return () => {
      el.removeEventListener("wheel", onWheel);
      if (wheelResetTimerRef.current != null) window.clearTimeout(wheelResetTimerRef.current);
      if (wheelUnlockTimerRef.current != null) window.clearTimeout(wheelUnlockTimerRef.current);
    };
  }, []);

  return (
    <section className="welcome-idea">
      <div className="welcome-idea-left">
        <span className="welcome-tag">{t("onboarding.welcome.tagTheIdea")}</span>
        <div className="welcome-idea-scroll" ref={scrollRef} onScroll={computeProgress}>
          {IDEA_THEMES.map((theme, i) => (
            <div className="welcome-idea-section" key={theme.headingKey}>
              <h2 className="welcome-idea-heading" {...(i === 0 ? { id: "welcome-title" } : {})}>
                {t(theme.headingKey)}
              </h2>
              <p className="welcome-body">{t(theme.bodyKey)}</p>
            </div>
          ))}
        </div>
      </div>
      <div className="welcome-idea-art" aria-hidden="true">
        <MorphVideoDotCloud
          srcs={IDEA_SRCS}
          videoSrc={SHELL_MARK_VIDEO_SRC}
          progressRef={progressRef}
          particleScale={1.6}
          monochrome
          sparkle
          className="welcome-video-cloud"
        />
      </div>
    </section>
  );
}

function PrimitivesStep() {
  const t = useTranslate();
  return (
    <section className="welcome-primitives">
      <span className="welcome-tag">{t("onboarding.welcome.tagHowItWorks")}</span>
      <h1 id="welcome-title" className="welcome-title">
        {t("onboarding.welcome.primitivesTitle")}
      </h1>
      <p className="welcome-body welcome-body-wide">
        {t("onboarding.welcome.primitivesBody")}
      </p>
      <div className="welcome-grid">
        {primitives.map((item, index) => (
          <article className="welcome-card" key={item.nameKey} style={{ "--i": index } as React.CSSProperties}>
            <Glyph name={item.glyph} size={20} className="welcome-card-glyph" />
            <h2 className="welcome-card-title">{t(item.nameKey)}</h2>
            <p className="welcome-card-copy">{t(item.copyKey)}</p>
          </article>
        ))}
      </div>
      <a className="welcome-textlink" href={DOCS_URL} target="_blank" rel="noreferrer">
        {t("onboarding.welcome.readDocs")}
        <Glyph name="chevronDown" size={14} className="welcome-textlink-arrow" />
      </a>
    </section>
  );
}

function PreviewStep() {
  const t = useTranslate();
  return (
    <section className="welcome-centered">
      <span className="welcome-tag">{t("onboarding.welcome.tagBeforeYouStart")}</span>
      <h1 id="welcome-title" className="welcome-title">
        {t("onboarding.welcome.previewTitle")}
      </h1>
      <p className="welcome-body">
        {t("onboarding.welcome.previewBody")}
      </p>
      <div className="welcome-support">
        <span className="welcome-support-label">{t("onboarding.welcome.supportLabel")}</span>
        <div className="welcome-support-links">
          <a className="welcome-pill" href={GITHUB_URL} target="_blank" rel="noreferrer">
            <GitHubIcon />
            {t("onboarding.welcome.starOnGithub")}
          </a>
          <a className="welcome-pill" href={X_URL} target="_blank" rel="noreferrer">
            <XIcon />
            {t("onboarding.welcome.followOnX")}
          </a>
        </div>
      </div>
    </section>
  );
}

function GitHubIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M12 2.3c-5.46 0-9.9 4.42-9.9 9.88 0 4.37 2.84 8.08 6.78 9.39.5.09.68-.22.68-.48 0-.24-.01-1.02-.02-1.85-2.76.6-3.34-1.17-3.34-1.17-.45-1.15-1.1-1.45-1.1-1.45-.9-.62.07-.61.07-.61 1 .07 1.52 1.02 1.52 1.02.88 1.51 2.31 1.08 2.88.82.09-.64.35-1.08.63-1.32-2.2-.25-4.52-1.1-4.52-4.9 0-1.08.39-1.97 1.02-2.66-.1-.25-.44-1.26.1-2.62 0 0 .83-.27 2.72 1.02.79-.22 1.64-.33 2.48-.33.84 0 1.69.11 2.48.33 1.89-1.29 2.72-1.02 2.72-1.02.54 1.36.2 2.37.1 2.62.64.69 1.02 1.58 1.02 2.66 0 3.81-2.32 4.65-4.53 4.9.36.31.68.92.68 1.86 0 1.34-.01 2.42-.01 2.75 0 .27.18.58.69.48a9.9 9.9 0 0 0 6.77-9.39c0-5.46-4.43-9.88-9.9-9.88Z"
      />
    </svg>
  );
}

function XIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M13.65 10.63 20.12 3h-1.53l-5.62 6.62L8.49 3H3.32l6.78 10.01L3.32 21h1.53l5.93-6.99L15.52 21h5.17l-7.04-10.37Zm-2.1 2.47-.69-1L5.4 4.16h2.36l4.41 6.41.69 1 5.73 8.33h-2.36l-4.68-6.8Z"
      />
    </svg>
  );
}
