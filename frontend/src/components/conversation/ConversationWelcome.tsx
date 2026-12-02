import { useTranslation } from "react-i18next";

export function ConversationWelcome() {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-center gap-3 sm:gap-4">
      <img src="/favicon.png" alt="Pi Science" width={48} height={48} className="h-10 w-10 shrink-0 rounded-card shadow-card sm:h-12 sm:w-12" />
      <h2 className="max-w-[26ch] font-sans text-[clamp(20px,5.5vw,24px)] font-semibold leading-[1.18] tracking-[-0.032em] text-text sm:text-[34px]">
        {t("welcome.researchGreeting")}
      </h2>
    </div>
  );
}
