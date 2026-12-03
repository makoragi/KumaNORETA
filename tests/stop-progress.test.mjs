import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createServer } from 'vite'

process.env.VITE_GTFS_RT_USE_MOCK = 'false'
const vite = await createServer({ server: { middlewareMode: true, ws: false }, appType: 'custom' })
after(() => vite.close())
const { rankBusCandidates } = await vite.ssrLoadModule('/src/domain/busEstimator.ts')
const { calculateEta, estimateTripProgress } = await vite.ssrLoadModule('/src/domain/eta.ts')
const { fetchVehiclePositions } = await vite.ssrLoadModule('/src/services/gtfsRt.ts')

const agency = { agencyId: 'toshibus', agencyName: '熊本都市バス' }
const position = { latitude: 32.8, longitude: 130.705, accuracyMeters: 5, capturedAt: new Date() }
const stops = [
  { ...agency, id: 'a', name: 'A', latitude: 32.8, longitude: 130.70 },
  { ...agency, id: 'b', name: 'B', latitude: 32.8, longitude: 130.71 },
  { ...agency, id: 'c', name: 'C', latitude: 32.8005, longitude: 130.71 },
  { ...agency, id: 'd', name: 'D', latitude: 32.8, longitude: 130.69 },
]
const route = { ...agency, id: 'route', shortName: 'R', longName: 'Route', color: '#000000' }
const trip = {
  id: 'trip',
  agencyId: agency.agencyId,
  routeId: route.id,
  headsign: 'D',
  stopIds: ['a', 'b', 'c', 'a', 'd'],
  stopTimes: [
    { stopId: 'a', stopSequence: 10, arrivalTime: '12:00:00' },
    { stopId: 'b', stopSequence: 20, arrivalTime: '12:05:00' },
    { stopId: 'c', stopSequence: 35, arrivalTime: '12:10:00' },
    { stopId: 'a', stopSequence: 50, arrivalTime: '12:15:00' },
    { stopId: 'd', stopSequence: 80, arrivalTime: '12:20:00' },
  ],
}

function candidateFor(progress) {
  const vehicle = { ...agency, ...position, tripId: trip.id, vehicleId: 'bus', timestamp: new Date(2026, 11, 3, 12, 12), ...progress }
  const [candidate] = rankBusCandidates(position, [vehicle], [trip], [route], stops)
  return candidate
}

test('missing status uses the stop sequence, even when the outbound segment is closer', () => {
  const candidate = candidateFor({ currentStopId: 'a', currentStopSequence: 50 })
  const progress = estimateTripProgress(candidate, stops)
  assert.match(candidate.reason, /C → A/)
  assert.equal(progress.previousStopIndex, 2)
  assert.equal(progress.nextStopIndex, 3)

  const eta = calculateEta(candidate, 'a', stops, progress)
  assert.equal(eta.remainingDistanceMeters, progress.distanceToNextStopMeters)
  assert.equal(eta.scheduledArrival.getMinutes(), 15)
  assert.ok(calculateEta(candidate, 'd', stops).remainingDistanceMeters > eta.remainingDistanceMeters)
})

test('candidate ranking uses the reported stop range for segment alignment', () => {
  const rider = { ...position, latitude: 32.80025 }
  const returning = { ...candidateFor({ currentStopSequence: 50 }).vehicle, vehicleId: 'returning' }
  const outbound = { ...returning, vehicleId: 'outbound', currentStopSequence: 20 }
  const candidates = rankBusCandidates(rider, [outbound, returning], [trip], [route], stops)
  assert.equal(candidates[0].vehicle.vehicleId, 'returning')
  assert.equal(candidates[0].distanceMeters, candidates[1].distanceMeters)
  assert.ok(candidates[0].score > candidates[1].score)
})

test('STOPPED_AT stays at the reported stop, including at the terminus', () => {
  const candidate = candidateFor({ currentStopId: 'a', currentStopSequence: 50, currentStatus: 'stopped-at' })
  const progress = estimateTripProgress(candidate, stops)
  assert.match(candidate.reason, /「A」付近/)
  assert.equal(progress.state, 'at-stop')
  assert.equal(progress.nextStopIndex, 3)
  assert.equal(calculateEta(candidate, 'a', stops).remainingDistanceMeters, 0)

  const finalCandidate = candidateFor({ currentStopSequence: 80, currentStatus: 'stopped-at' })
  assert.equal(estimateTripProgress(finalCandidate, stops).state, 'at-final-stop')
  assert.equal(calculateEta(finalCandidate, 'd', stops).remainingDistanceMeters, 0)
  assert.equal(calculateEta(finalCandidate, 'a', stops), undefined)
})

test('INCOMING_AT uses the approach to the reported stop', () => {
  const candidate = candidateFor({ currentStopId: 'a', currentStopSequence: 50, currentStatus: 'incoming-at' })
  assert.match(candidate.reason, /C → A/)
  assert.equal(estimateTripProgress(candidate, stops).nextStopIndex, 3)

  const firstCandidate = candidateFor({ currentStopSequence: 10, currentStatus: 'incoming-at' })
  const progress = estimateTripProgress(firstCandidate, stops)
  assert.equal(progress.state, 'before-first-stop')
  assert.ok(progress.distanceToNextStopMeters > 0)
})

test('missing or invalid progress falls back to the position-based segment', () => {
  for (const fields of [
    {},
    { currentStopId: 'a' },
    { currentStopSequence: 2 },
    { currentStopSequence: 50, currentStopId: 'b' },
  ]) {
    const candidate = candidateFor(fields)
    assert.match(candidate.reason, /停留所進捗は未使用/)
    assert.equal(estimateTripProgress(candidate, stops).nextStopIndex, 1)
  }
})

function bytesField(field, value) {
  const bytes = Buffer.from(value)
  return Buffer.concat([Buffer.from([field * 8 + 2, bytes.length]), bytes])
}

function vehicleFeed(status) {
  const coords = Buffer.from([13, 0, 0, 0, 0, 21, 0, 0, 0, 0])
  coords.writeFloatLE(position.latitude, 1)
  coords.writeFloatLE(position.longitude, 6)
  const vehicle = Buffer.concat([
    bytesField(1, bytesField(1, 'trip')),
    bytesField(2, coords),
    Buffer.from([24, 50]),
    status === undefined ? Buffer.alloc(0) : Buffer.from([32, status]),
    bytesField(7, 'a'),
    bytesField(8, bytesField(1, 'bus')),
  ])
  return bytesField(2, bytesField(4, vehicle))
}

test('protobuf vehicle progress survives decoding and uses each operator namespace in all mode', async (context) => {
  context.mock.method(globalThis, 'fetch', async (url) => {
    const status = url.includes('toshibus') ? undefined : url.includes('sankobus') ? 1 : 0
    return new Response(vehicleFeed(status))
  })

  const single = await fetchVehiclePositions('toshibus')
  assert.equal(single[0].currentStopId, 'a')
  assert.equal(single[0].currentStopSequence, 50)
  assert.equal(single[0].currentStatus, undefined)

  const vehicles = await fetchVehiclePositions('all')
  assert.equal(vehicles.length, 4)
  for (const vehicle of vehicles) {
    assert.equal(vehicle.tripId, `${vehicle.agencyId}:trip`)
    assert.equal(vehicle.vehicleId, `${vehicle.agencyId}:bus`)
    assert.equal(vehicle.currentStopId, `${vehicle.agencyId}:a`)
    assert.equal(vehicle.currentStopSequence, 50)
  }
  const byOperator = new Map(vehicles.map((vehicle) => [vehicle.agencyId, vehicle]))
  assert.equal(byOperator.get('toshibus').currentStatus, undefined)
  assert.equal(byOperator.get('sankobus').currentStatus, 'stopped-at')
  assert.equal(byOperator.get('kumabus').currentStatus, 'incoming-at')
})
