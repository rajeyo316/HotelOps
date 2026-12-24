import { HotelApiClient, HotelApiError } from '../../server/hotelApiClient.ts';

const [baseUrl, mutationJournalPath, session, operation] = process.argv.slice(2);
const api = new HotelApiClient({ baseUrl, mutationJournalPath, apiKey: 'isolated-restart-test', maxRps: 4 });
api.setMutationSession(session);
await api.getStatus();
try {
  const result = await (operation === 'reply'
    ? api.replyMessage({ message_id: 'M1', text: 'Private fixture message', topics: ['question'], escalate: false })
    : operation === 'repair' ? api.repairRoom('203', 'report-7')
    : operation === 'clean' ? api.cleanRoom('203', '10:00')
    : api.assignRoom('B1', '203'));
  console.log(JSON.stringify({ acknowledged: true, replayed: Boolean(result.replayedAcknowledgement) }));
} catch (error) {
  console.log(JSON.stringify({ acknowledged: false, uncertain: error instanceof HotelApiError && error.uncertain }));
}
