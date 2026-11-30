import { useTranslation } from "react-i18next";

export function ConversationWelcome() {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <img src="/favicon.png" alt="Pi Science" width={48} height={48} className="rounded-card shadow-card" />
      <h2 className="max-w-[26ch] font-sans text-[28px] font-semibold leading-[1.18] tracking-[-0.032em] text-text sm:text-[34px]">
        {t("welcome.researchGreeting")}
      </h2>
    </div>
  );
}
