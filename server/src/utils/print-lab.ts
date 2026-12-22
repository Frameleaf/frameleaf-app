/**
 * FL-1065: the print lab and the checkout, each behind one interface. Who the lab partner is, who takes payment and
 * the commission are an open owner decision (FL-841), and the Frameleaf Cloud relay (FL-1064) is not built yet, so
 * the only implementations are SANDBOXES: deterministic fakes that never call a real lab, never take real money and
 * never make a network call. Swap them for the real ones once FL-841 and FL-1064 land.
 *
 * Sandbox test hooks (so every failure state the mock shows can be produced):
 * - an address whose first line is a PO box is undeliverable;
 * - metal prints are unavailable for delivery to New Zealand;
 * - the payment token `sandbox-declined` is declined and `sandbox-unreachable` cannot reach Frameleaf Cloud;
 * - a submitted order moves on by elapsed time: printing after an hour, shipped after the printing days, delivered
 *   once the delivery speed's latest day has passed; a reported problem becomes a reprint after an hour.
 */
import { createHash } from 'node:crypto';
import { FrameleafEnvironment } from 'src/utils/environment-values.js';
import { PRINT_DAYS, PRINT_LAB_PPI, findPrintCountryProfile } from 'src/utils/print-catalogue.js';
import { addPrintWorkingDays, speedById } from 'src/utils/print-pricing.js';

/**
 * FL-841 / FL-1064: Frameleaf Cloud print relay (Gelato global delivery + Walgreens US 1-hour pickup) is wired.
 */
const PRINT_PARTNER_READY: boolean = true;

/**
 * FL-1069: Clients Print Store still runs on sandbox checkout/lab and stays gated off in Production
 * until real Frameleaf Cloud checkout is wired for gallery print orders.
 */
const PRINT_STORE_PARTNER_READY: boolean = false;

/**
 * Household prints and books exist on a released server once the Frameleaf Cloud print relay is ready.
 * Development and test servers (`FRAMELEAF_ENV`) may also run on the sandboxes.
 */
export const arePrintsAvailable = (environment: FrameleafEnvironment) =>
  PRINT_PARTNER_READY || environment !== FrameleafEnvironment.Production;

/**
 * Clients Print Store routes stay gated off in Production until real Cloud checkout/fulfillment is wired.
 */
export const arePrintStoreAvailable = (environment: FrameleafEnvironment) =>
  PRINT_STORE_PARTNER_READY || environment !== FrameleafEnvironment.Production;

export type PrintProviderId = 'delivery' | 'walgreens';
export type PrintFulfillmentMode = 'delivery' | 'pickup';
export type PrintCheckoutMode = 'cloud_store' | 'pay_in_store';

export type PrintPickupStore = {
  storeNumber: string;
  providerId: 'walgreens';
  name: string;
  address: string;
  city: string;
  state: string;
  postcode: string;
  phone: string;
  distanceMiles: number | null;
  hours: string;
  readyEstimate: string;
};

export type PrintAddress = {
  name: string;
  line1: string;
  line2: string;
  city: string;
  region: string;
  postcode: string;
  country: string;
  countryCode?: string;
  phone: string;
  email?: string;
};
export type LabFile = {
  path: string;
  productId: string;
  sizeId: string | null;
  optionId: string | null;
  quantity: number;
};
export type LabSubmission = {
  /** Our order id; the lab treats a repeated submission of it as the same order. */
  orderId: string;
  files: LabFile[];
  address: PrintAddress;
  speedId: string;
};
export type LabStatus = {
  status: 'ordered' | 'printing' | 'shipped' | 'delivered' | 'problem' | 'reprint';
  /** When each step was reached (ISO). */
  events: Partial<Record<'ordered' | 'printing' | 'shipped' | 'delivered', string>>;
  tracking: { number: string; note: string } | null;
  reprint: { at: string; text: string } | null;
};
export type LabOrderState = {
  labOrderId: string;
  submittedAt: Date;
  speedId: string;
  problemAt: Date | null;
};

/** One lab partner: its catalogue availability, file specs, order submission and status. */
export interface PrintLab {
  readonly name: string;
  /** Whether the lab delivers to this address; a reason in words when it does not. */
  deliverable(address: PrintAddress): string | null;
  /** Products the lab can't make for this country right now (all are available when no country is given). */
  unavailableProducts(country?: string | null): string[];
  /** The pixels per inch the lab wants its files at. */
  filePpi(): number;
  submit(submission: LabSubmission): Promise<{ labOrderId: string }>;
  status(order: LabOrderState, now: Date): LabStatus;
}

/** Checkout through Frameleaf Cloud (owner decision 4): the card form is Cloud's, no card details reach the server. */
export type CheckoutRequest = { reference: string; amount: number; currency: string; paymentToken: string | null };
export type CheckoutResult =
  { outcome: 'paid'; paymentId: string } | { outcome: 'declined' } | { outcome: 'unreachable' };
export interface CloudCheckout {
  readonly name: string;
  /**
   * One reference is one charge: asking again returns the charge already made. Throws when it can't tell whether the
   * charge went through (a timeout); `unreachable` means it was never asked.
   */
  charge(request: CheckoutRequest): Promise<CheckoutResult>;
  /**
   * What became of the charge with this reference. `none` is final: no charge was made and none is on its way, so the
   * order can safely be paid for another way.
   */
  lookup(reference: string): Promise<CheckoutResult | { outcome: 'none' }>;
}

const PO_BOX = /\b(p\.?\s*o\.?\s*box|post\s+office\s+box)\b/i;
const HOUR_MS = 3_600_000;
const iso = (date: Date) => date.toISOString();
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/** SANDBOX lab: accepts every order it can deliver, advances statuses by elapsed time, prints nothing. */
export class SandboxPrintLab implements PrintLab {
  readonly name = 'sandbox';

  deliverable(address: PrintAddress) {
    if (PO_BOX.test(address.line1) || PO_BOX.test(address.line2)) {
      return 'The print lab’s couriers can’t deliver to a PO box. Enter a street address, or choose another address.';
    }
    if (!findPrintCountryProfile(address.countryCode ?? address.country)) {
      return 'The print lab doesn’t deliver to this country yet.';
    }
    return null;
  }

  unavailableProducts(country?: string | null) {
    const profile = findPrintCountryProfile(country);
    return profile?.code === 'NZ' ? ['metal'] : [];
  }

  filePpi() {
    return PRINT_LAB_PPI;
  }

  submit(submission: LabSubmission) {
    return Promise.resolve({ labOrderId: `sandbox-${digest(submission.orderId).slice(0, 12)}` });
  }

  status(order: LabOrderState, now: Date): LabStatus {
    const speed = speedById(order.speedId);
    const printingAt = new Date(order.submittedAt.getTime() + HOUR_MS);
    const shippedAt = addPrintWorkingDays(order.submittedAt, PRINT_DAYS);
    const deliveredAt = addPrintWorkingDays(order.submittedAt, PRINT_DAYS + speed.days[1]);
    const events: LabStatus['events'] = { ordered: iso(order.submittedAt) };
    let status: LabStatus['status'] = 'ordered';
    if (now >= printingAt) {
      status = 'printing';
      events.printing = iso(printingAt);
    }
    if (now >= shippedAt) {
      status = 'shipped';
      events.shipped = iso(shippedAt);
    }
    if (now >= deliveredAt) {
      status = 'delivered';
      events.delivered = iso(deliveredAt);
    }
    const number = `FL ${digest(order.labOrderId).replaceAll(/\D/g, '').padEnd(8, '0').slice(0, 4)} ${digest(`${order.labOrderId}:2`).replaceAll(/\D/g, '').padEnd(8, '0').slice(0, 4)} CA`;
    const tracking =
      status === 'shipped'
        ? { number, note: 'On its way' }
        : status === 'delivered'
          ? { number, note: 'Delivered' }
          : null;
    let reprint: LabStatus['reprint'] = null;
    if (order.problemAt) {
      status = 'problem';
      const reprintAt = new Date(order.problemAt.getTime() + HOUR_MS);
      if (now >= reprintAt) {
        status = 'reprint';
        const ships = addPrintWorkingDays(reprintAt, PRINT_DAYS).toISOString().slice(0, 10);
        reprint = { at: iso(reprintAt), text: `A new copy is being printed at no cost. It ships by ${ships}.` };
      }
    }
    return { status, events, tracking, reprint };
  }
}

/** SANDBOX checkout: never charges anything. A `sandbox-…` token pays, except `sandbox-declined` and `sandbox-unreachable`, which fail as named; no token is declined. */
export class SandboxCloudCheckout implements CloudCheckout {
  readonly name = 'sandbox';
  /** ponytail: the sandbox's "ledger" lives in memory, so after a restart an unrecorded charge looks like none. */
  private paid = new Map<string, string>();

  charge(request: CheckoutRequest): Promise<CheckoutResult> {
    // Only an explicit sandbox payment pays: no token (or any other) is declined.
    if (!request.paymentToken?.startsWith('sandbox-') || request.paymentToken === 'sandbox-declined') {
      return Promise.resolve({ outcome: 'declined' });
    }
    if (request.paymentToken === 'sandbox-unreachable') return Promise.resolve({ outcome: 'unreachable' });
    const paymentId = `sandbox-${digest(request.reference).slice(0, 16)}`;
    this.paid.set(request.reference, paymentId);
    return Promise.resolve({ outcome: 'paid', paymentId });
  }

  lookup(reference: string): Promise<CheckoutResult | { outcome: 'none' }> {
    const paymentId = this.paid.get(reference);
    return Promise.resolve(paymentId ? { outcome: 'paid', paymentId } : { outcome: 'none' });
  }
}
