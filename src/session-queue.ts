import { Deferred, Effect } from "effect"

interface Ticket {
  ready: Deferred.Deferred<void>
  released: boolean
  canceledWaiters?: number
}

export type SessionQueues = Map<string, Ticket[]>

function compact(queue: Ticket[]) {
  let live = 0
  for (const ticket of queue) {
    if (!ticket.released) queue[live++] = ticket
  }
  queue.length = live
}

export function sessionQueue(queues: SessionQueues) {
  function enqueue(sessionID: string) {
    const queue = queues.get(sessionID) ?? []
    const ticket: Ticket = { ready: Deferred.makeUnsafe<void>(), released: false }
    if (!queue.length) {
      queues.set(sessionID, queue)
      Deferred.doneUnsafe(ticket.ready, Effect.void)
    }
    queue.push(ticket)

    function release() {
      if (ticket.released) return
      ticket.released = true
      const holder = queue[0]
      if (ticket !== holder) {
        // Bound the backlog behind a stalled holder without shifting the array
        // on every cancellation. Only the holder can wake the next waiter.
        holder.canceledWaiters = (holder.canceledWaiters ?? 0) + 1
        if (holder.canceledWaiters * 2 >= queue.length) {
          compact(queue)
          holder.canceledWaiters = 0
        }
        return
      }
      // Older activations can leave released tickets without updating the count.
      if (ticket.canceledWaiters || queue[1]?.released) compact(queue)
      else queue.shift()
      if (queue.length) Deferred.doneUnsafe(queue[0].ready, Effect.void)
      else queues.delete(sessionID)
    }

    return { ticket, release }
  }

  function run<A, E, R>(acquire: Effect.Effect<ReturnType<typeof enqueue>>, action: Effect.Effect<A, E, R>) {
    return Effect.acquireUseRelease(
      acquire,
      ({ ticket }) => {
        if (ticket.released) return Effect.interrupt
        return Deferred.await(ticket.ready).pipe(Effect.andThen(action))
      },
      ({ release }) => Effect.sync(release),
    )
  }

  // Reserve synchronously at admission, before the background fiber can lose
  // its place to a later toggle.
  function reserveSession(sessionID: string) {
    const reservation = enqueue(sessionID)
    return {
      release: reservation.release,
      run: <A, E, R>(action: Effect.Effect<A, E, R>) => run(Effect.succeed(reservation), action),
    }
  }

  function serialized<A, E, R>(sessionID: string, action: Effect.Effect<A, E, R>) {
    return run(Effect.sync(() => enqueue(sessionID)), action)
  }

  return { reserveSession, serialized }
}
