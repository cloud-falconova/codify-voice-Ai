import { FakeCalendar, type CalendarAdapter } from './calendar.ts';
import { UnconfiguredMessaging, type MessagingAdapter } from './messaging.ts';
import { DevOnlyScanner, type UploadScanner } from './scanner.ts';
import { FakeTelephony, type TelephonyAdapter } from './telephony.ts';
import { FetchTransport, type WebhookTransport } from './webhookTransport.ts';

export interface Adapters {
  telephony: TelephonyAdapter;
  calendar: CalendarAdapter;
  /** Separate fake calendar so rehearsals never touch simulated-call availability. */
  rehearsalCalendar: CalendarAdapter;
  messaging: MessagingAdapter;
  scanner: UploadScanner;
  webhooks: WebhookTransport;
  /** Tool timeout in ms (lowered in tests). */
  toolTimeoutMs: number;
}

export function fakeAdapters(overrides: Partial<Adapters> = {}): Adapters {
  return {
    telephony: new FakeTelephony(),
    calendar: new FakeCalendar(),
    rehearsalCalendar: new FakeCalendar(),
    messaging: new UnconfiguredMessaging(),
    scanner: new DevOnlyScanner(),
    webhooks: new FetchTransport(),
    toolTimeoutMs: 1500,
    ...overrides,
  };
}
