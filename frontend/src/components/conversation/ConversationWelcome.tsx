import { useTranslation } from "react-i18next";

export function ConversationWelcome() {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <div
        aria-hidden="true"
        className="flex h-12 w-12 items-center justify-center rounded-card bg-gradient-to-br from-accent to-accent-fill text-[22px] font-semibold tracking-tight text-accent-fg shadow-card ring-1 ring-inset ring-white/25"
      >
        π
      </div>
      <h2 className="max-w-[26ch] font-sans text-[28px] font-semibold leading-[1.18] tracking-[-0.032em] text-text sm:text-[34px]">
        {t("welcome.researchGreeting")}
      </h2>
    </div>
  );
}
