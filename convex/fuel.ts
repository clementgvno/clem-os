import { ConvexError, v } from 'convex/values'
import { mutation, query } from './_generated/server'
import { fuelProductValidator } from './schema'
import { requireOrgMember } from './lib/auth'
import { requireOrgModule } from './lib/modules'
import { FUEL_LIMITS, addDays, computeLedger, isIsoDate } from './lib/fuel'
import type { MutationCtx } from './_generated/server'
import type { Doc, Id } from './_generated/dataModel'
import type { FuelDelivery, FuelEntry, FuelProduct } from './lib/fuel'

// Fuel margin module. The client computes the ledger from `list` with the
// same engine the mutations use for their checks (`convex/lib/fuel.ts`).

const MAX_DELIVERIES_PER_DAY = 20
const MAX_GAPS_PER_CALL = 400

type DayKey = {
  orgId: Id<'organizations'>
  product: FuelProduct
  date: string
}

type DayFields = {
  sold?: number
  price?: number
  deliveries: Array<FuelDelivery>
  fixStock?: number
  fixPmp?: number
  stockOnly?: boolean
  gapIgnored?: boolean
}

const dayArgs = {
  orgId: v.id('organizations'),
  product: fuelProductValidator,
  date: v.string(),
}

function toEntry(doc: Doc<'fuelDays'>): FuelEntry {
  return {
    date: doc.date,
    sold: doc.sold,
    price: doc.price,
    deliveries: doc.deliveries,
    fixStock: doc.fixStock,
    fixPmp: doc.fixPmp,
    stockOnly: doc.stockOnly,
  }
}

/**
 * `daysAhead` days after today at most. One extra day of slack: the server's
 * UTC date can lag the station's local one.
 */
function checkDate(date: string, daysAhead = 0) {
  const max = addDays(new Date().toISOString().slice(0, 10), daysAhead + 1)
  if (!isIsoDate(date) || date > max) throw new ConvexError('invalid_date')
}

function checkInt(value: number, min: number, max: number) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConvexError('invalid_value')
  }
}

async function loadHistory(ctx: MutationCtx, key: DayKey) {
  return await ctx.db
    .query('fuelDays')
    .withIndex('by_org_and_product_and_date', (q) =>
      q.eq('orgId', key.orgId).eq('product', key.product),
    )
    .collect()
}

/** The computed day, or `not_started` when no starting stock precedes it. */
function requireRow(history: Array<Doc<'fuelDays'>>, date: string) {
  const row = computeLedger(history.map(toEntry), date).find(
    (r) => r.date === date,
  )
  if (!row) throw new ConvexError('not_started')
  return row
}

/** Applies `change` to the day and deletes the row once nothing is left in it. */
async function writeDay(
  ctx: MutationCtx,
  key: DayKey,
  history: Array<Doc<'fuelDays'>>,
  userId: Id<'users'>,
  change: (day: DayFields) => DayFields,
) {
  const existing = history.find((d) => d.date === key.date)
  const next = change({
    sold: existing?.sold,
    price: existing?.price,
    deliveries: [...(existing?.deliveries ?? [])],
    fixStock: existing?.fixStock,
    fixPmp: existing?.fixPmp,
    stockOnly: existing?.stockOnly,
    gapIgnored: existing?.gapIgnored,
  })
  const empty =
    next.sold === undefined &&
    next.price === undefined &&
    next.deliveries.length === 0 &&
    next.fixStock === undefined &&
    next.gapIgnored === undefined
  if (empty) {
    if (existing) await ctx.db.delete('fuelDays', existing._id)
    return
  }
  const doc = { ...key, ...next, updatedBy: userId, updatedAt: Date.now() }
  if (existing) await ctx.db.replace('fuelDays', existing._id, doc)
  else await ctx.db.insert('fuelDays', doc)
}

export const list = query({
  args: { orgId: v.id('organizations') },
  handler: async (ctx, { orgId }) => {
    await requireOrgMember(ctx, orgId)
    await requireOrgModule(ctx, orgId, 'fuel')
    const docs = await ctx.db
      .query('fuelDays')
      .withIndex('by_org_and_product_and_date', (q) => q.eq('orgId', orgId))
      .collect()
    const names = new Map<Id<'users'>, string>()
    for (const userId of new Set(docs.map((d) => d.updatedBy))) {
      const user = await ctx.db.get('users', userId)
      names.set(userId, user?.name || user?.email || '')
    }
    return docs.map((d) => ({
      ...toEntry(d),
      product: d.product,
      gapIgnored: d.gapIgnored ?? false,
      updatedByName: names.get(d.updatedBy) ?? '',
      updatedAt: d.updatedAt,
    }))
  },
})

/** Pump price incl. VAT from that day on. `null` goes back to the previous day's. */
export const setPrice = mutation({
  args: { ...dayArgs, price: v.union(v.number(), v.null()) },
  handler: async (ctx, { price, ...key }) => {
    const { user } = await requireOrgMember(ctx, key.orgId)
    await requireOrgModule(ctx, key.orgId, 'fuel')
    checkDate(key.date)
    if (price !== null) {
      checkInt(price, FUEL_LIMITS.minPumpPrice, FUEL_LIMITS.maxPumpPrice)
    }
    const history = await loadHistory(ctx, key)
    requireRow(history, key.date)
    await writeDay(ctx, key, history, user._id, (day) => ({
      ...day,
      price: price ?? undefined,
    }))
    return null
  },
})

export const addDelivery = mutation({
  args: { ...dayArgs, liters: v.number(), price: v.number() },
  handler: async (ctx, { liters, price, ...key }) => {
    const { user } = await requireOrgMember(ctx, key.orgId)
    await requireOrgModule(ctx, key.orgId, 'fuel')
    // An order whose liters and price are already known can be typed ahead.
    checkDate(key.date, FUEL_LIMITS.maxDaysAhead)
    checkInt(liters, 1, FUEL_LIMITS.maxLiters)
    checkInt(price, FUEL_LIMITS.minUnitPrice, FUEL_LIMITS.maxUnitPrice)
    const history = await loadHistory(ctx, key)
    requireRow(history, key.date)
    await writeDay(ctx, key, history, user._id, (day) => {
      if (day.deliveries.length >= MAX_DELIVERIES_PER_DAY) {
        throw new ConvexError('invalid_value')
      }
      return { ...day, deliveries: [...day.deliveries, { liters, price }] }
    })
    return null
  },
})

/** Removes delivery `index`, only if it still is the one the client saw. */
export const removeDelivery = mutation({
  args: {
    ...dayArgs,
    index: v.number(),
    liters: v.number(),
    price: v.number(),
  },
  handler: async (ctx, { index, liters, price, ...key }) => {
    const { user } = await requireOrgMember(ctx, key.orgId)
    await requireOrgModule(ctx, key.orgId, 'fuel')
    const history = await loadHistory(ctx, key)
    await writeDay(ctx, key, history, user._id, (day) => {
      const target = day.deliveries.at(index)
      if (!target || target.liters !== liters || target.price !== price) {
        throw new ConvexError('stale')
      }
      return {
        ...day,
        deliveries: day.deliveries.filter((_, i) => i !== index),
      }
    })
    return null
  },
})

/**
 * Stock read on the tank gauge this morning; it settles the day before's
 * volume sold. With `pmp`: the starting stock, or a PMP correction. `null`
 * clears the reading (and its PMP), except on the starting day.
 *
 * With `keepSold`, a stock correction: the day before's volume sold is left as
 * it is, known or not, instead of absorbing the difference. A corrected
 * stock stays a correction until it is cleared.
 */
export const setStock = mutation({
  args: {
    ...dayArgs,
    stock: v.union(v.number(), v.null()),
    pmp: v.optional(v.number()),
    keepSold: v.optional(v.boolean()),
  },
  handler: async (ctx, { stock, pmp, keepSold, ...key }) => {
    const { user } = await requireOrgMember(ctx, key.orgId)
    await requireOrgModule(ctx, key.orgId, 'fuel')
    checkDate(key.date)
    const history = await loadHistory(ctx, key)

    if (stock === null) {
      const start = history.find(
        (d) => d.fixStock !== undefined && d.fixPmp !== undefined,
      )
      if (start?.date === key.date) throw new ConvexError('cannot_clear_start')
      await writeDay(ctx, key, history, user._id, (day) => ({
        ...day,
        fixStock: undefined,
        fixPmp: undefined,
        stockOnly: undefined,
      }))
      return null
    }

    checkInt(stock, 0, FUEL_LIMITS.maxLiters)
    if (pmp !== undefined) {
      checkInt(pmp, FUEL_LIMITS.minUnitPrice, FUEL_LIMITS.maxUnitPrice)
    } else {
      requireRow(history, key.date)
    }
    const yesterday = addDays(key.date, -1)
    const rows = computeLedger(history.map(toEntry), key.date)
    const yRow = rows.find((r) => r.date === yesterday)
    const corrected = rows.find((r) => r.date === key.date)?.corrected
    const correcting = yRow?.available != null && (corrected || keepSold)
    if (!correcting && yRow?.available != null && stock > yRow.available) {
      throw new ConvexError('stock_exceeds_available')
    }

    await writeDay(ctx, key, history, user._id, (day) => ({
      ...day,
      fixStock: stock,
      fixPmp: pmp ?? day.fixPmp,
      stockOnly: correcting || undefined,
    }))
    // A correction pins the volume sold, even one derived so far. Otherwise a
    // volume typed on the pump counter would hide the derived one.
    const ySold =
      correcting && !yRow.negativeSold ? (yRow.sold ?? undefined) : undefined
    if (history.find((d) => d.date === yesterday)?.sold !== ySold) {
      await writeDay(
        ctx,
        { ...key, date: yesterday },
        history,
        user._id,
        (day) => ({ ...day, sold: ySold }),
      )
    }
    return null
  },
})

/**
 * Volume sold that day, read on the pump counter: the alternative to the next
 * morning's gauge reading. One fact settles each day-to-day boundary, so this
 * clears the next morning's reading (its stock is then computed), exactly as
 * `setStock` clears the day before's volume. Except a corrected stock, which
 * stands whatever was sold. `null` clears the volume.
 */
export const setSold = mutation({
  args: { ...dayArgs, sold: v.union(v.number(), v.null()) },
  handler: async (ctx, { sold, ...key }) => {
    const { user } = await requireOrgMember(ctx, key.orgId)
    await requireOrgModule(ctx, key.orgId, 'fuel')
    checkDate(key.date)
    const history = await loadHistory(ctx, key)
    const row = requireRow(history, key.date)

    if (sold !== null) {
      checkInt(sold, 0, FUEL_LIMITS.maxLiters)
      if (row.available !== null && sold > row.available) {
        throw new ConvexError('sold_exceeds_available')
      }
    }
    const tomorrow = addDays(key.date, 1)
    const next = history.find((d) => d.date === tomorrow)
    const nextCorrected =
      computeLedger(history.map(toEntry), tomorrow).find(
        (r) => r.date === tomorrow,
      )?.corrected ?? false
    if (sold !== null && next?.fixStock !== undefined && !nextCorrected) {
      // A PMP correction rides on that reading: dropping it would lose it.
      if (next.fixPmp !== undefined) throw new ConvexError('next_pmp_fixed')
      await writeDay(
        ctx,
        { ...key, date: tomorrow },
        history,
        user._id,
        (day) => ({ ...day, fixStock: undefined }),
      )
    }
    if (sold === null && nextCorrected) {
      // Corrections saved before `stockOnly` existed: without a volume beside
      // them, their gap would turn into sales.
      await writeDay(
        ctx,
        { ...key, date: tomorrow },
        history,
        user._id,
        (day) => ({ ...day, stockOnly: true }),
      )
    }
    await writeDay(ctx, key, history, user._id, (day) => ({
      ...day,
      sold: sold ?? undefined,
    }))
    return null
  },
})

/**
 * Dismisses (or brings back) the missing-stock warning of past mornings that
 * will never be filled in, e.g. after a holiday nobody logged. Changes no
 * figure: those days keep an unknown volume and stay out of the totals.
 */
export const setGapsIgnored = mutation({
  args: {
    orgId: v.id('organizations'),
    gaps: v.array(
      v.object({ product: fuelProductValidator, date: v.string() }),
    ),
    ignored: v.boolean(),
  },
  handler: async (ctx, { orgId, gaps, ignored }) => {
    const { user } = await requireOrgMember(ctx, orgId)
    await requireOrgModule(ctx, orgId, 'fuel')
    if (gaps.length > MAX_GAPS_PER_CALL) throw new ConvexError('invalid_value')
    const byProduct = new Map<FuelProduct, Set<string>>()
    for (const { product, date } of gaps) {
      checkDate(date)
      byProduct.set(product, (byProduct.get(product) ?? new Set()).add(date))
    }
    for (const [product, dates] of byProduct) {
      const history = await loadHistory(ctx, { orgId, product, date: '' })
      for (const date of dates) {
        await writeDay(
          ctx,
          { orgId, product, date },
          history,
          user._id,
          (day) => ({
            ...day,
            gapIgnored: ignored || undefined,
          }),
        )
      }
    }
    return null
  },
})
