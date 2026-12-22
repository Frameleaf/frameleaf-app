import type { PrintOrder } from '$lib/frameleaf/prints/api';
import { addressLines } from '$lib/frameleaf/prints/prints';

type Labels = {
  title: string;
  placed: string;
  deliverTo: string;
  subtotal: string;
  delivery: string;
  deliveryValue?: string;
  tax: string;
  paid: string;
  pickupCodeLabel?: string;
  money: (cents: number) => string;
};

const escape = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/**
 * A receipt for an order, as a small HTML page the browser saves and prints, built only from the
 * server's figures. The server has no receipt file yet; the lab partner's receipt may replace it (FL-841).
 */
export function receiptHtml(order: PrintOrder, labels: Labels): string {
  const row = (label: string, value: string, strong = false) =>
    `<tr${strong ? ' class="total"' : ''}><td>${escape(label)}</td><td>${escape(value)}</td></tr>`;
  const items = order.items
    .map((item) =>
      row(
        `${item.quantity} × ${item.title}${item.detail ? ` (${item.detail})` : ''}`,
        labels.money(item.unitPrice * item.quantity),
      ),
    )
    .join('');
  const locationLines = order.pickupStore
    ? [
        order.pickupStore.name,
        order.pickupStore.address,
        `${order.pickupStore.city}, ${order.pickupStore.state} ${order.pickupStore.postcode}`.trim(),
        ...(order.pickupStore.hours ? [order.pickupStore.hours] : []),
      ].filter((line) => line.trim().length > 0)
    : addressLines(order.address);
  const pickupCodeSection =
    order.pickupCode && labels.pickupCodeLabel
      ? `<p><strong>${escape(labels.pickupCodeLabel)}</strong><br>${escape(order.pickupCode)}</p>`
      : '';
  const deliveryAmount = labels.deliveryValue ?? labels.money(order.totals.shipping);
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escape(labels.title)}</title><style>
body{font:14px/1.5 system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 24px;color:#101416}
h1{font-size:20px;margin:0 0 4px}table{width:100%;border-collapse:collapse;margin:24px 0}
td{padding:6px 0;border-bottom:1px solid #d6dde1}td:last-child{text-align:right}.total td{font-weight:600;border-bottom:0}
</style></head><body><h1>${escape(labels.title)}</h1><p>${escape(labels.placed)}</p>
<p><strong>${escape(labels.deliverTo)}</strong><br>${locationLines.map((line) => escape(line)).join('<br>')}</p>
${pickupCodeSection}<table>${items}${row(labels.subtotal, labels.money(order.totals.subtotal))}${row(labels.delivery, deliveryAmount)}${row(labels.tax, labels.money(order.totals.tax))}${row(labels.paid, labels.money(order.totals.total), true)}</table>
</body></html>`;
}
