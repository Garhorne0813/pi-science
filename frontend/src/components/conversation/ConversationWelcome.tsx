import { useTranslation } from "react-i18next";

export function ConversationWelcome() {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-center gap-3 sm:gap-4">
      <img src="/favicon.png" alt="Pi Science" width={40} height={40} className="h-9 w-9 shrink-0 rounded-card sm:h-10 sm:w-10" />
      <h2 className="max-w-[26ch] font-sans text-[clamp(20px,4.8vw,24px)] font-semibold leading-[1.2] tracking-[-0.03em] text-text sm:text-[28px]">
        {t("welcome.researchGreeting")}
      </h2>
    </div>
  );
}
