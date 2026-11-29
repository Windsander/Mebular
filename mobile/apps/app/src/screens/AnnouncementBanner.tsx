import { errorText } from '../i18n';
import { useApp } from '../state/RuntimeProvider';
import { Banner } from '../components/Banner';

/** Global last-error banner. Successful actions clear it through the runtime. */
export function AnnouncementBanner() {
  const { runtime, snapshot, locale } = useApp();
  if (snapshot.lastError === undefined) return null;
  return (
    <Banner
      tone="danger"
      body={errorText(locale, snapshot.lastError.code)}
      onDismiss={() => runtime.dismissError()}
    />
  );
}
