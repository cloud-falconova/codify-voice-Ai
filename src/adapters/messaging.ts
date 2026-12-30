/** Messaging (e.g. WhatsApp) interface. No provider is connected in P0. */
export interface MessagingAdapter {
  readonly configured: boolean;
  send(
    orgId: string,
    idempotencyKey: string,
    to: string,
    template: string,
  ): Promise<{ messageId: string }>;
}

export class UnconfiguredMessaging implements MessagingAdapter {
  readonly configured = false;
  async send(): Promise<{ messageId: string }> {
    throw new Error('messaging_not_configured');
  }
}
