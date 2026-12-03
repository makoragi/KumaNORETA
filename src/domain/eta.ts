import { distanceMeters, projectOntoStopSegment, resolveVehicleStopRange } from './busEstimator'
import type { BusCandidate, EtaResult, Stop, TripProgress } from '../types'

const BUS_SPEED_METERS_PER_MINUTE = 250
const DWELL_MINUTES_PER_STOP = 0.75

function resolveTripStops(candidate: BusCandidate, stops: Stop[]) {
  const stopsById = new Map(stops.map((stop) => [stop.id, stop]))
  return candidate.trip.stopIds.map((stopId) => stopsById.get(stopId))
}

function parseGtfsTimeToDate(time: string, referenceDate: Date): Date | undefined {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(time)
  if (!match) return undefined

  const hours = Number.parseInt(match[1], 10)
  const minutes = Number.parseInt(match[2], 10)
  const seconds = Number.parseInt(match[3] ?? '0', 10)
  if ([hours, minutes, seconds].some((value) => Number.isNaN(value))) return undefined

  const scheduled = new Date(referenceDate)
  scheduled.setHours(0, 0, 0, 0)
  scheduled.setTime(scheduled.getTime() + ((hours * 60 + minutes) * 60 + seconds) * 1_000)

  const halfDayMs = 12 * 60 * 60 * 1_000
  if (scheduled.getTime() - referenceDate.getTime() > halfDayMs) {
    scheduled.setDate(scheduled.getDate() - 1)
  } else if (referenceDate.getTime() - scheduled.getTime() > halfDayMs) {
    scheduled.setDate(scheduled.getDate() + 1)
  }

  return scheduled
}

export function estimateTripProgress(candidate: BusCandidate, stops: Stop[]): TripProgress | undefined {
  const tripStops = resolveTripStops(candidate, stops)
    .map((stop, index) => ({ stop, index }))
    .filter((entry): entry is { stop: Stop; index: number } => entry.stop !== undefined)
  if (tripStops.length === 0) return undefined

  const range = resolveVehicleStopRange(candidate.vehicle, candidate.trip, stops)
  if (range?.previousStop) {
    const progress = projectOntoStopSegment(candidate.vehicle, range.previousStop, range.stop).progress
    return buildSegmentProgress(range.previousStop, range.stop, range.stopIndex - 1, range.stopIndex, progress)
  }

  if (range || tripStops.length === 1) {
    const stop = range?.stop ?? tripStops[0].stop
    const index = range?.stopIndex ?? tripStops[0].index
    const isBeforeFirst = range && range.status !== 'stopped-at'
    const state = tripStops.length === 1
      ? 'single-stop-trip'
      : isBeforeFirst
        ? 'before-first-stop'
        : index === candidate.trip.stopIds.length - 1
          ? 'at-final-stop'
          : 'at-stop'

    return {
      state,
      previousStop: stop,
      nextStop: stop,
      previousStopIndex: index,
      nextStopIndex: index,
      segmentProgress: state === 'before-first-stop' ? 0 : 1,
      distanceFromPreviousStopMeters: 0,
      distanceToNextStopMeters: state === 'before-first-stop' ? distanceMeters(candidate.vehicle, stop) : 0,
    }
  }

  let bestSegment: { index: number; distance: number; progress: number } | undefined
  for (let index = 0; index < tripStops.length - 1; index += 1) {
    const projection = projectOntoStopSegment(candidate.vehicle, tripStops[index].stop, tripStops[index + 1].stop)
    if (!bestSegment || projection.distance < bestSegment.distance) {
      bestSegment = { index, ...projection }
    }
  }

  if (!bestSegment) return undefined

  const previous = tripStops[bestSegment.index]
  const next = tripStops[bestSegment.index + 1]
  const result = buildSegmentProgress(previous.stop, next.stop, previous.index, next.index, bestSegment.progress)
  if (
    bestSegment.index === tripStops.length - 2 &&
    bestSegment.progress >= 0.97 &&
    distanceMeters(candidate.vehicle, next.stop) <= 80
  ) {
    result.state = 'at-final-stop'
  }
  return result
}

function buildSegmentProgress(
  previousStop: Stop,
  nextStop: Stop,
  previousStopIndex: number,
  nextStopIndex: number,
  segmentProgress: number,
): TripProgress {
  const segmentLengthMeters = distanceMeters(previousStop, nextStop)
  const distanceFromPreviousStopMeters = segmentLengthMeters * segmentProgress
  return {
    state: 'between-stops',
    previousStop,
    nextStop,
    previousStopIndex,
    nextStopIndex,
    segmentProgress,
    distanceFromPreviousStopMeters,
    distanceToNextStopMeters: segmentLengthMeters - distanceFromPreviousStopMeters,
  }
}

export function calculateEta(
  candidate: BusCandidate,
  destinationStopId: string,
  stops: Stop[],
  tripProgress?: TripProgress,
): EtaResult | undefined {
  const stop = stops.find((item) => item.id === destinationStopId)
  if (!stop) return undefined

  const progress = tripProgress ?? estimateTripProgress(candidate, stops)
  if (!progress) return undefined

  const tripStops = resolveTripStops(candidate, stops)
  const currentIndex = progress.nextStopIndex
  const destinationStopIndex = candidate.trip.stopIds.indexOf(destinationStopId, currentIndex)
  if (destinationStopIndex < 0) return undefined

  let remainingDistanceMeters = progress.state === 'at-final-stop' ? 0 : progress.distanceToNextStopMeters

  for (let index = currentIndex; index < destinationStopIndex; index += 1) {
    const currentStop = tripStops[index]
    const nextStop = tripStops[index + 1]
    if (!currentStop || !nextStop) return undefined
    remainingDistanceMeters += distanceMeters(currentStop, nextStop)
  }

  const remainingStops = Math.max(0, destinationStopIndex - currentIndex)
  const minutesUntilArrival = Math.max(
    1,
    Math.ceil(remainingDistanceMeters / BUS_SPEED_METERS_PER_MINUTE + remainingStops * DWELL_MINUTES_PER_STOP),
  )
  const scheduledStopTime = candidate.trip.stopTimes?.[destinationStopIndex]
  const scheduledArrival = scheduledStopTime?.arrivalTime
    ? parseGtfsTimeToDate(scheduledStopTime.arrivalTime, candidate.vehicle.timestamp)
    : undefined

  const etaReferenceTime = candidate.vehicle.timestamp

  return {
    stop,
    estimatedArrival: new Date(etaReferenceTime.getTime() + minutesUntilArrival * 60_000),
    scheduledArrival,
    minutesUntilArrival,
    remainingDistanceMeters,
    source: 'distance-model',
  }
}
