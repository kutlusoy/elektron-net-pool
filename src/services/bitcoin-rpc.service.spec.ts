import { ConfigService } from '@nestjs/config';
import * as bitcoinjs from 'bitcoinjs-lib';

import { BatchBusyError, BatchUnavailableError, BitcoinRpcService, IBatchTemplate, templateFromBatch } from './bitcoin-rpc.service';
import { elektronRegtest } from '../utils/elektron-network';

const script = (n: number) => Buffer.concat([Buffer.from([0x00, 0x14]), Buffer.alloc(20, n)]);
const address = (n: number) => bitcoinjs.address.fromOutputScript(script(n), elektronRegtest);

const batch = (count: number): IBatchTemplate => ({
    tip: 'ab'.repeat(32),
    height: 130,
    version: 0x20000000,
    bits: '207fffff',
    target: '7fffff' + '00'.repeat(29),
    curtime: 1,
    mintime: 1,
    coinbasevalue: 500000000,
    coinbase_script_sig_prefix: '0182',
    witness_commitment_script: '6a24aa21a9ed' + '11'.repeat(32),
    transactions: [],
    candidates: Array.from({ length: count }, (_, n) => ({ attestation_script: '6a0182' + '20' + n.toString(16).padStart(2, '0').repeat(32), coinbase_txid: '', coinbase_hex: '' })),
});

function service(post: jest.Mock) {
    const svc = new BitcoinRpcService(new ConfigService({ NETWORK: 'regtest' }), null);
    (svc as any).client = { post };
    return svc;
}

describe('BitcoinRpcService batch templates', () => {
    it('asks for the scripts of the addresses and returns one template each', async () => {
        const post = jest.fn().mockResolvedValue({ data: { result: batch(2), error: null } });
        const templates = await service(post).getBatchTemplates([address(1), address(2)]);

        const request = post.mock.calls[0][1];
        expect(request.method).toBe('getattestationbatch');
        expect(request.params[0].candidates).toEqual([
            { outputs: [{ scriptPubKey: script(1).toString('hex') }] },
            { outputs: [{ scriptPubKey: script(2).toString('hex') }] },
        ]);
        expect(Object.keys(templates)).toEqual([address(1), address(2)]);
        // the attestation of the address is the first required output, the witness commitment the second
        expect(templates[address(2)].coinbase_required_outputs.map(o => o.scriptPubKey)).toEqual([batch(2).candidates[1].attestation_script, batch(2).witness_commitment_script]);
        expect(templates[address(1)].previousblockhash).toBe('ab'.repeat(32));
        expect(templates[address(1)].coinbase_script_sig_prefix).toBe('0182');
        expect(templates[address(1)].transactions).toBe(templates[address(2)].transactions);
    });

    it('splits more than 500 addresses into several calls', async () => {
        const post = jest.fn().mockImplementation(async (_url, body) => ({ data: { result: batch(body.params[0].candidates.length), error: null } }));
        const addresses = Array.from({ length: 1200 }, (_, n) => bitcoinjs.address.fromOutputScript(Buffer.concat([Buffer.from([0x00, 0x14]), Buffer.alloc(18, 1), Buffer.from([n >> 8, n & 255])]), elektronRegtest));
        const templates = await service(post).getBatchTemplates(addresses);

        expect(post.mock.calls.map(c => c[1].params[0].candidates.length)).toEqual([500, 500, 200]);
        expect(Object.keys(templates)).toHaveLength(1200);
    });

    it('reports an unavailable batch call as such', async () => {
        for (const error of [{ code: -32601, message: 'Method not found' }, { code: -1, message: 'unsupported-height: batch attestation needs the MuHash attestation' }]) {
            const post = jest.fn().mockResolvedValue({ data: { result: null, error } });
            await expect(service(post).getBatchTemplates([address(1)])).rejects.toBeInstanceOf(BatchUnavailableError);
        }
    });

    it('reads the JSON-RPC error behind an HTTP 500 and tells a busy node from an unavailable batch call', async () => {
        const busy = jest.fn().mockRejectedValue({ message: 'Request failed with status code 500', response: { status: 500, data: { result: null, error: { code: -1, message: 'getattestationbatch is busy, try again' } } } });
        await expect(service(busy).getBatchTemplates([address(1)])).rejects.toBeInstanceOf(BatchBusyError);

        const other = jest.fn().mockRejectedValue({ message: 'Request failed with status code 500', response: { status: 500, data: { result: null, error: { code: -8, message: 'candidates must hold 1 to 4096 entries' } } } });
        await expect(service(other).getBatchTemplates([address(1)])).rejects.toEqual({ code: -8, message: 'candidates must hold 1 to 4096 entries' });
    });

    it('does not mix up the number of answers', async () => {
        const post = jest.fn().mockResolvedValue({ data: { result: batch(1), error: null } });
        await expect(service(post).getBatchTemplates([address(1), address(2)])).rejects.toThrow('returned 1 candidates for 2 addresses');
    });

    it('builds the template of a candidate', () => {
        const t = templateFromBatch(batch(1), batch(1).candidates[0]);
        expect(t.height).toBe(130);
        expect(t.coinbasevalue).toBe(500000000);
    });
});

describe('BitcoinRpcService single templates', () => {
    const answer = { data: { result: { height: 1, transactions: [] }, error: null } };

    it('keeps at most TEMPLATE_RPC_CONCURRENCY calls in flight', async () => {
        let inFlight = 0;
        let peak = 0;
        const post = jest.fn().mockImplementation(async () => {
            inFlight++;
            peak = Math.max(peak, inFlight);
            await new Promise(resolve => setTimeout(resolve, 5));
            inFlight--;
            return answer;
        });
        const svc = service(post);
        await Promise.all(Array.from({ length: 40 }, (_, n) => svc.getBlockTemplate(address(n + 1))));
        expect(post).toHaveBeenCalledTimes(40);
        expect(peak).toBeLessThanOrEqual(8);
        expect(peak).toBeGreaterThan(1);
    });

    it('asks again when the node refuses the call with HTTP 503', async () => {
        const post = jest.fn()
            .mockRejectedValueOnce(new Error('Request failed with status code 503'))
            .mockRejectedValueOnce(new Error('Request failed with status code 503'))
            .mockResolvedValue(answer);
        const template = await service(post).getBlockTemplate(address(1));
        expect(template.height).toBe(1);
        expect(post).toHaveBeenCalledTimes(3);
    });

    it('gives up on other errors at once', async () => {
        const post = jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED'));
        await expect(service(post).getBlockTemplate(address(1))).rejects.toThrow('Error getblocktemplate');
        expect(post).toHaveBeenCalledTimes(1);
    });
});
