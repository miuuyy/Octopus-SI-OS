import type { GestureArtId } from "./GestureIllustration";
import type { MessageKey } from "../../i18n/catalog";

export type GestureGuideId = "point" | "pinch" | "carry" | "throw" | "resize";

export type GestureGuideEntry = Readonly<{ titleKey: MessageKey; sentenceKey: MessageKey; art: GestureArtId }>;

export const GESTURE_GUIDE: Readonly<Record<GestureGuideId, GestureGuideEntry>> = {
  point: {
    titleKey: "settings.gestures.guidePointTitle",
    sentenceKey: "settings.gestures.guidePointSentence",
    art: "point",
  },
  pinch: {
    titleKey: "settings.gestures.guidePinchTitle",
    sentenceKey: "settings.gestures.guidePinchSentence",
    art: "pinch",
  },
  carry: {
    titleKey: "settings.gestures.guideCarryTitle",
    sentenceKey: "settings.gestures.guideCarrySentence",
    art: "carry",
  },
  throw: {
    titleKey: "settings.gestures.guideThrowTitle",
    sentenceKey: "settings.gestures.guideThrowSentence",
    art: "throw",
  },
  resize: {
    titleKey: "settings.gestures.guideResizeTitle",
    sentenceKey: "settings.gestures.guideResizeSentence",
    art: "resize",
  },
};
