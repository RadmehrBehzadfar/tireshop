import Link from "next/link";
import { notFound } from "next/navigation";

import {
  CustomerCloseForm,
  CustomerContactForm,
  CustomerEmailChangeForm,
  CustomerOptOutForm,
  CustomerResetLinkForm,
} from "@/components/admin/CustomerHelp";
import { DataPoint, PageHeader, Section } from "@/components/admin/Shell";
import { StatGrid, StatTile } from "@/components/admin/Stat";
import {
  AppointmentStatusPill,
  OrderStatusPill,
  StatusPill,
  StorageStatusPill,
} from "@/components/admin/StatusPill";
import {
  EmptyRow,
  EmptyState,
  MoneyTD,
  RowLink,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Table,
  TableFrame,
  Tick,
  TickHead,
} from "@/components/admin/Table";
import { SpecBadge } from "@/components/ui";
import {
  closeCustomerAccountAction,
  saveCustomerContactAction,
  sendCustomerResetLinkAction,
  startCustomerEmailChangeAction,
} from "@/lib/admin/customer-actions";
import { PROMOTION_TYPE_LABELS } from "@/lib/admin/describe";
import { getCustomerDetail, isRowId, type CustomerConsentEvent } from "@/lib/admin/queries";
import { APPOINTMENT_TYPE_LABELS, FULFILMENT_LABELS, formatStoredCents } from "@/lib/admin/status";
import { formatClock, formatDay, formatDayGap, formatDayTime } from "@/lib/admin/time";
import type { PromotionType } from "@/db";
import { requireRole } from "@/lib/auth/session";
import { recordStaffOptOutAction } from "@/lib/compliance/staff-actions";

const ACCOUNT_LABELS: Record<string, string> = {
  retail: "Retail account",
  trade: "Trade account · net 30",
};

const SEASON_LABELS: Record<string, string> = {
  winter: "Winter set",
  summer: "Summer set",
};

const CONSENT_KIND_LABELS: Record<string, string> = {
  marketing_email: "Offers and news",
  service_reminders: "Swap-season reminders",
  terms_of_sale: "Terms of sale",
  privacy_policy: "Privacy policy",
};

const CONSENT_SOURCE_LABELS: Record<string, string> = {
  register: "at sign-up",
  account: "in their account",
  checkout: "at checkout",
  unsubscribe_link: "by unsubscribe link",
  staff: "told the shop",
  import: "imported",
};

function consentSource(event: CustomerConsentEvent): string {
  const how = CONSENT_SOURCE_LABELS[event.source] ?? event.source;
  return event.recordedByName == null ? how : `${how} · recorded by ${event.recordedByName}`;
}

/**
 * One customer, whole. Their order history, the cars behind those orders, what
 * is sitting in the rack under their name, and every promotion they have taken.
 */
export default async function CustomerDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  await requireRole("owner", "staff");

  const { id } = await params;
  const customerId = Number(id);
  if (!isRowId(customerId)) notFound();

  const detail = await getCustomerDetail(customerId);
  if (detail == null) notFound();

  // Reading it was recorded as a staff access by getCustomerDetail (P-089).
  const { customer, now, consent } = detail;
  const isOwner = detail.actor.isOwner;
  const open = customer.deletedAt == null;
  const redeemedCents = detail.redemptions.reduce(
    (total, redemption) => total + redemption.amountCents,
    0,
  );

  return (
    <>
      <PageHeader
        eyebrow="Customer"
        title={customer.name}
        description={
          <>
            {ACCOUNT_LABELS[customer.accountType] ?? customer.accountType} ·{" "}
            {customer.city ?? "no city on file"} · on the books since{" "}
            {formatDay(customer.createdAt)}
            {customer.deletedAt != null && ` · account closed ${formatDay(customer.deletedAt)}`}
          </>
        }
        actions={
          customer.orderCount >= 2 ? (
            <StatusPill label={`Repeat · ${customer.orderCount}×`} tone="good" />
          ) : customer.orderCount === 1 ? (
            <StatusPill label="One order" tone="neutral" />
          ) : (
            <StatusPill label="No orders yet" tone="dead" />
          )
        }
      />

      <StatGrid columns={4} className="mb-s-5">
        <StatTile
          label="Orders"
          value={String(customer.orderCount)}
          hint={
            customer.firstOrderAt == null
              ? "Nothing bought yet."
              : `First ${formatDay(customer.firstOrderAt)}`
          }
          accent
        />
        <StatTile
          label="Lifetime value"
          value={formatStoredCents(customer.lifetimeCents)}
          hint={
            customer.discountCents === 0
              ? "Nothing came off these orders."
              : `after −${formatStoredCents(customer.discountCents)} of discount`
          }
        />
        <StatTile
          label="Average order"
          value={customer.orderCount === 0 ? "—" : formatStoredCents(customer.averageCents)}
          hint={
            detail.cadenceDays == null
              ? "Needs two orders before a rhythm shows."
              : `Back roughly every ${detail.cadenceDays} days`
          }
        />
        <StatTile
          label="Last order"
          value={customer.lastOrderAt == null ? "—" : formatDay(customer.lastOrderAt)}
          hint={
            customer.lastOrderAt == null
              ? "No order on the books."
              : formatDayGap(now, customer.lastOrderAt)
          }
        />
      </StatGrid>

      <div className="grid gap-s-5 lg:grid-cols-[minmax(0,2fr)_minmax(300px,1fr)]">
        <div className="min-w-0">
          <Section
            title="Order history"
            description="Every order under this account, newest first — including the ones that did not go through."
            className="mt-0"
          >
            <TableFrame>
              <Table minWidth={760}>
                <THead>
                  <tr>
                    <TickHead />
                    <TH>Reference</TH>
                    <TH>Placed</TH>
                    <TH>Status</TH>
                    <TH>Fulfilment</TH>
                    <TH align="right">Items</TH>
                    <TH align="right">Discount</TH>
                    <TH align="right">Total</TH>
                  </tr>
                </THead>
                <TBody>
                  {detail.orders.length === 0 ? (
                    <EmptyRow colSpan={8}>
                      This account has never placed an order.
                    </EmptyRow>
                  ) : (
                    detail.orders.map((order) => (
                      <TR key={order.id}>
                        <Tick />
                        <TD mono>
                          <RowLink href={`/admin/orders/${order.id}`} mono>
                            {order.reference}
                          </RowLink>
                        </TD>
                        <TD mono muted>
                          <span className="block text-chrome">{formatDay(order.placedAt)}</span>
                          <span className="mt-s-1 block">
                            {formatDayGap(now, order.placedAt)}
                          </span>
                        </TD>
                        <TD>
                          <OrderStatusPill status={order.status} />
                        </TD>
                        <TD muted>
                          {FULFILMENT_LABELS[order.fulfilment] ?? order.fulfilment}
                        </TD>
                        <TD align="right" mono muted>
                          <span className="block text-chrome">{order.itemQty}</span>
                          {order.tireQty > 0 && (
                            <span className="mt-s-1 block">{order.tireQty} tires</span>
                          )}
                        </TD>
                        <MoneyTD muted={order.discountCents === 0}>
                          {order.discountCents === 0
                            ? "—"
                            : `−${formatStoredCents(order.discountCents)}`}
                        </MoneyTD>
                        <MoneyTD>{formatStoredCents(order.totalCents)}</MoneyTD>
                      </TR>
                    ))
                  )}
                </TBody>
              </Table>
            </TableFrame>
            <p className="mt-s-3 text-small text-steel">
              {detail.cancelled.orders === 0
                ? "Nothing cancelled or refunded on this account."
                : `${detail.cancelled.orders} of these were cancelled or refunded, worth ${formatStoredCents(
                    detail.cancelled.valueCents,
                  )}. That money is not counted in the lifetime figure above.`}
            </p>
          </Section>

          <Section
            title="What they buy"
            description="Every earned order line, grouped the way the catalogue is."
            className="mt-s-5"
          >
            {detail.categories.length === 0 ? (
              <EmptyState title="Nothing bought yet">
                The first order will break down here by category.
              </EmptyState>
            ) : (
              <TableFrame>
                <Table minWidth={480}>
                  <THead>
                    <tr>
                      <TickHead />
                      <TH>Category</TH>
                      <TH align="right">Units</TH>
                      <TH align="right">Spent</TH>
                    </tr>
                  </THead>
                  <TBody>
                    {detail.categories.map((row) => (
                      <TR key={row.category}>
                        <Tick />
                        <TD>{row.category}</TD>
                        <TD align="right" mono>
                          {row.qty}
                        </TD>
                        <MoneyTD>{formatStoredCents(row.revenueCents)}</MoneyTD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
              </TableFrame>
            )}
          </Section>

          <Section
            title="Promotions redeemed"
            description="What this customer has actually taken off the price, and on which order."
            className="mt-s-5"
          >
            {detail.redemptions.length === 0 ? (
              <EmptyState title="No promotion ever used">
                Every order on this account was paid at list price.
              </EmptyState>
            ) : (
              <>
                <TableFrame>
                  <Table minWidth={640}>
                    <THead>
                      <tr>
                        <TickHead />
                        <TH>Promotion</TH>
                        <TH>Code</TH>
                        <TH>Order</TH>
                        <TH>Taken</TH>
                        <TH align="right">Off the price</TH>
                      </tr>
                    </THead>
                    <TBody>
                      {detail.redemptions.map((redemption) => (
                        <TR key={redemption.id}>
                          <Tick />
                          <TD>
                            <RowLink href={`/admin/promotions/${redemption.promotionId}`}>
                              {redemption.promotionName}
                            </RowLink>
                            <span className="mt-s-1 block text-small text-steel">
                              {PROMOTION_TYPE_LABELS[redemption.promotionType as PromotionType] ??
                                redemption.promotionType}
                            </span>
                          </TD>
                          <TD mono muted>
                            {redemption.code ?? "—"}
                          </TD>
                          <TD mono>
                            {redemption.orderId == null || redemption.orderReference == null ? (
                              <span className="text-steel">—</span>
                            ) : (
                              <RowLink href={`/admin/orders/${redemption.orderId}`} mono>
                                {redemption.orderReference}
                              </RowLink>
                            )}
                          </TD>
                          <TD mono muted>
                            {formatDay(redemption.redeemedAt)}
                          </TD>
                          <MoneyTD>−{formatStoredCents(redemption.amountCents)}</MoneyTD>
                        </TR>
                      ))}
                    </TBody>
                  </Table>
                </TableFrame>
                <p className="mt-s-3 text-small text-steel">
                  {formatStoredCents(redeemedCents)} handed to this customer across{" "}
                  {detail.redemptions.length}{" "}
                  {detail.redemptions.length === 1 ? "redemption" : "redemptions"}.
                </p>
              </>
            )}
          </Section>
        </div>

        {/* ─────────────────────────────────────────────────── the rail ── */}
        <div className="flex min-w-0 flex-col gap-s-5">
          <Panel title="Contact">
            <div className="flex flex-col gap-s-3">
              <DataPoint label="Email" value={customer.email} mono />
              <DataPoint label="City" value={customer.city ?? "Not given"} />
              <DataPoint
                label="Account"
                value={`#${customer.id} · ${customer.role} · ${customer.accountType}`}
                mono
              />
              {open ? (
                <div className="border-t border-edge pt-s-3">
                  <CustomerContactForm
                    userId={customer.id}
                    phone={customer.phone}
                    notes={customer.notes}
                    action={saveCustomerContactAction}
                  />
                </div>
              ) : (
                <>
                  <DataPoint label="Phone" value={customer.phone ?? "Not given"} mono />
                  {customer.notes != null && (
                    <p className="border-t border-edge pt-s-3 text-small text-steel">{customer.notes}</p>
                  )}
                </>
              )}
            </div>
          </Panel>

          {open ? (
            <Panel title="Account help">
              <div className="flex flex-col gap-s-5">
                <HelpBlock title="Password">
                  <CustomerResetLinkForm userId={customer.id} action={sendCustomerResetLinkAction} />
                </HelpBlock>
                <HelpBlock title="Email address">
                  {isOwner ? (
                    <CustomerEmailChangeForm userId={customer.id} action={startCustomerEmailChangeAction} />
                  ) : (
                    <p className="text-small text-steel">
                      Moving an account to a new address is the owner&rsquo;s job: ask them, with the new
                      address the customer gave you.
                    </p>
                  )}
                </HelpBlock>
                {isOwner && (
                  <HelpBlock title="Close the account">
                    <CustomerCloseForm
                      userId={customer.id}
                      email={customer.email}
                      action={closeCustomerAccountAction}
                    />
                  </HelpBlock>
                )}
              </div>
            </Panel>
          ) : (
            <Panel title="Account help">
              <p className="text-small text-steel">
                This account is closed and its personal details are erased. There is nothing to send it
                and nobody to call.
              </p>
            </Panel>
          )}

          <Panel title={`Email consent · ${consent.events.length}`}>
            <div className="flex flex-col gap-s-4">
              <div className="flex flex-col gap-s-3">
                <DataPoint
                  label="Offers and news"
                  value={consent.marketingEmail ? "May be sent" : "Not to be sent"}
                />
                <DataPoint
                  label="Swap-season reminders"
                  value={consent.serviceReminders ? "May be sent" : "Stopped"}
                />
              </div>
              {consent.events.length === 0 ? (
                <p className="text-small text-steel">
                  Nothing recorded for this address: no sign-up box ticked, no unsubscribe.
                </p>
              ) : (
                <ol className="flex flex-col gap-s-3 border-t border-edge pt-s-3">
                  {consent.events.map((event) => (
                    <li key={event.id} title={event.wording}>
                      <p className="text-small text-chrome">
                        {CONSENT_KIND_LABELS[event.kind] ?? event.kind} ·{" "}
                        {event.action === "granted" ? "given" : "withdrawn"}
                      </p>
                      <p className="mt-s-1 font-mono text-[11px] text-steel">
                        {formatDayTime(event.occurredAt)} · {consentSource(event)}
                      </p>
                    </li>
                  ))}
                </ol>
              )}
              {open && (
                <div className="border-t border-edge pt-s-3">
                  <CustomerOptOutForm userId={customer.id} action={recordStaffOptOutAction} />
                </div>
              )}
            </div>
          </Panel>

          <Panel title={`Vehicles · ${detail.vehicles.length}`}>
            {detail.vehicles.length === 0 ? (
              <p className="text-small text-steel">No car saved against this account.</p>
            ) : (
              <div className="flex flex-col gap-s-4">
                {detail.vehicles.map((vehicle) => (
                  <div key={vehicle.id} className="border-t border-edge pt-s-3 first:border-t-0 first:pt-0">
                    <div className="flex flex-wrap items-baseline justify-between gap-s-2">
                      <span className="text-body text-chrome">
                        {vehicle.year} {vehicle.make} {vehicle.model}
                        {vehicle.trim == null ? "" : ` ${vehicle.trim}`}
                      </span>
                      {vehicle.isDefault && <StatusPill label="Default" tone="neutral" />}
                    </div>
                    {vehicle.nickname != null && (
                      <p className="mt-s-1 text-small text-steel">“{vehicle.nickname}”</p>
                    )}
                    <div className="mt-s-2 flex flex-wrap items-center gap-s-2">
                      {vehicle.sizeCode != null && (
                        <SpecBadge label="Fitment" value={vehicle.sizeCode} chamfered />
                      )}
                      {vehicle.plate != null && (
                        <SpecBadge label="Plate" value={vehicle.plate} chamfered />
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Panel>

          <Panel title={`Addresses · ${detail.addresses.length}`}>
            {detail.addresses.length === 0 ? (
              <p className="text-small text-steel">
                Nothing on file — this account has only ever picked up or installed here.
              </p>
            ) : (
              <div className="flex flex-col gap-s-3">
                {detail.addresses.map((address) => (
                  <DataPoint
                    key={address.id}
                    label={address.label ?? "Address"}
                    value={
                      <>
                        {address.line1}
                        {address.line2 == null ? "" : `, ${address.line2}`}
                        <br />
                        {address.city}, {address.province}{" "}
                        <span className="font-mono">{address.postalCode}</span>
                      </>
                    }
                  />
                ))}
              </div>
            )}
          </Panel>

          <Panel title={`Storage · ${detail.storage.length}`}>
            {detail.storage.length === 0 ? (
              <p className="text-small text-steel">Nothing of theirs is in the rack.</p>
            ) : (
              <div className="flex flex-col gap-s-4">
                {detail.storage.map((contract) => (
                  <div key={contract.id} className="border-t border-edge pt-s-3 first:border-t-0 first:pt-0">
                    <div className="flex items-baseline justify-between gap-s-3">
                      <span className="font-mono text-mono-spec text-chrome">{contract.bay}</span>
                      <StorageStatusPill status={contract.status} />
                    </div>
                    <p className="mt-s-1 font-mono text-[11px] text-steel">
                      {contract.reference} · {formatDay(contract.startsAt)} →{" "}
                      {formatDay(contract.endsAt)} · {formatDayGap(now, contract.endsAt)}
                    </p>
                    <p className="mt-s-2 text-small text-steel">
                      {SEASON_LABELS[contract.season] ?? contract.season} ·{" "}
                      {contract.tireCount} tires · {formatStoredCents(contract.priceCents)} the season
                      {contract.autoRenew ? " · auto-renews" : ""}
                    </p>
                    {contract.tireDescription != null && (
                      <p className="mt-s-1 text-small text-steel">{contract.tireDescription}</p>
                    )}
                    {contract.sizeCode != null && (
                      <span className="mt-s-2 inline-flex">
                        <SpecBadge label="Size" value={contract.sizeCode} chamfered />
                      </span>
                    )}
                    {contract.vehicle != null && (
                      <p className="mt-s-2 text-small text-steel">{contract.vehicle}</p>
                    )}
                    <p className="mt-s-1 font-mono text-[11px] text-steel">
                      {contract.reminderSentAt == null
                        ? "no reminder sent"
                        : `reminder sent ${formatDay(contract.reminderSentAt)}`}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </Panel>

          <Panel title={`Bays · ${detail.appointments.length}`}>
            {detail.appointments.length === 0 ? (
              <p className="text-small text-steel">Never booked a bay.</p>
            ) : (
              <div className="flex flex-col gap-s-4">
                {detail.appointments.map((appointment) => (
                  <div
                    key={appointment.id}
                    className="border-t border-edge pt-s-3 first:border-t-0 first:pt-0"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-s-3">
                      <span className="text-small text-chrome">
                        {APPOINTMENT_TYPE_LABELS[appointment.type] ?? appointment.type}
                      </span>
                      <AppointmentStatusPill status={appointment.status} />
                    </div>
                    <p className="mt-s-1 font-mono text-[11px] text-steel">
                      {appointment.reference} · {formatDay(appointment.startsAt)}{" "}
                      {formatClock(appointment.startsAt)}–{formatClock(appointment.endsAt)} · bay{" "}
                      {appointment.bay}
                    </p>
                    <p className="mt-s-1 text-small text-steel">
                      {appointment.serviceName ?? "No service line attached"} ·{" "}
                      {formatDayGap(now, appointment.startsAt)}
                    </p>
                    {appointment.vehicle != null && (
                      <p className="mt-s-1 text-small text-steel">{appointment.vehicle}</p>
                    )}
                    {appointment.orderId != null && appointment.orderReference != null && (
                      <p className="mt-s-1">
                        <Link
                          href={`/admin/orders/${appointment.orderId}`}
                          className="font-mono text-[11px] text-chrome underline-offset-4 hover:text-torch hover:underline"
                        >
                          {appointment.orderReference}
                        </Link>
                      </p>
                    )}
                    {appointment.customerNote != null && (
                      <p className="mt-s-2 text-small text-steel">
                        “{appointment.customerNote}”
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </Panel>

          <Panel title="Record">
            <div className="flex flex-col gap-s-3">
              <DataPoint label="Joined" value={formatDayTime(customer.createdAt)} mono />
              <DataPoint
                label="First order"
                value={customer.firstOrderAt == null ? "—" : formatDayTime(customer.firstOrderAt)}
                mono
              />
              <DataPoint
                label="Last order"
                value={customer.lastOrderAt == null ? "—" : formatDayTime(customer.lastOrderAt)}
                mono
              />
              <DataPoint
                label="Cancelled / refunded"
                value={
                  detail.cancelled.orders === 0
                    ? "None"
                    : `${detail.cancelled.orders} · ${formatStoredCents(detail.cancelled.valueCents)}`
                }
                mono
              />
              <DataPoint
                label="Sets in the rack"
                value={String(customer.storageCount)}
                mono
              />
            </div>
          </Panel>
        </div>
      </div>
    </>
  );
}

/** One job inside the Account help panel. */
function HelpBlock({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="border-t border-edge pt-s-4 first:border-t-0 first:pt-0">
      <h3 className="mb-s-2 font-body text-small normal-case text-chrome">{title}</h3>
      {children}
    </div>
  );
}

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="chamfer-14 border border-edge bg-panel p-s-5">
      <h2 className="mb-s-4 font-mono text-mono-label uppercase text-steel">{title}</h2>
      {children}
    </section>
  );
}
