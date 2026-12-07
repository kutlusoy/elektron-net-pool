import { BehaviorSubject } from 'rxjs';

import { MockRecording1 } from '../../test/models/MockRecording1';
import { IBlockTemplate } from '../models/bitcoin-rpc/IBlockTemplate';
import { IMiningInfo } from '../models/bitcoin-rpc/IMiningInfo';
import { BatchBusyError, BatchUnavailableError } from './bitcoin-rpc.service';
import { StratumV1JobsService } from './stratum-v1-jobs.service';

const addr = (n: number) => `rbe1q${String(n).padStart(8, '0')}`;

describe('StratumV1JobsService', () => {
    let miningInfo$: BehaviorSubject<IMiningInfo>;
    let rpc: { newBlock$: any, getBlockTemplate: jest.Mock, getBatchTemplates: jest.Mock };
    let consoleLogSpy: jest.SpyInstance;
    let consoleWarnSpy: jest.SpyInstance;
    let height: number;

    // One template per height; the transactions array is shared, as in a batch answer.
    const templateAt = (h: number, transactions = MockRecording1.BLOCK_TEMPLATE.transactions): IBlockTemplate => ({
        ...MockRecording1.BLOCK_TEMPLATE,
        transactions,
        height: h,
    });
    const newBlock = () => {
        height++;
        miningInfo$.next({ blocks: height } as IMiningInfo);
    };
    const create = (env: { BATCH_WINDOW_MS?: string, TEMPLATE_SHARE_MS?: string } = {}) => {
        process.env.BATCH_WINDOW_MS = env.BATCH_WINDOW_MS ?? '0';
        process.env.TEMPLATE_SHARE_MS = env.TEMPLATE_SHARE_MS ?? '1000';
        return new StratumV1JobsService(rpc as any);
    };

    beforeEach(() => {
        consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        height = MockRecording1.BLOCK_TEMPLATE.height;
        miningInfo$ = new BehaviorSubject({ blocks: height } as IMiningInfo);
        rpc = {
            newBlock$: miningInfo$.asObservable(),
            getBlockTemplate: jest.fn(async () => templateAt(height, MockRecording1.BLOCK_TEMPLATE.transactions.map(t => ({ ...t })))),
            getBatchTemplates: jest.fn(async (addresses: string[]) => {
                const shared = MockRecording1.BLOCK_TEMPLATE.transactions.map(t => ({ ...t }));
                return Object.fromEntries(addresses.map(a => [a, templateAt(height, shared)]));
            }),
        };
    });

    afterEach(() => {
        consoleLogSpy.mockRestore();
        consoleWarnSpy.mockRestore();
        delete process.env.BATCH_WINDOW_MS;
        delete process.env.TEMPLATE_SHARE_MS;
    });

    it('should create job templates from block templates', async () => {
        const service = create();
        const jobTemplate = await service.buildTemplateFor(addr(1));

        expect(jobTemplate.blockData).toEqual(expect.objectContaining({
            id: '1',
            height: MockRecording1.BLOCK_TEMPLATE.height,
            clearJobs: true,
            coinbasevalue: MockRecording1.BLOCK_TEMPLATE.coinbasevalue,
        }));
        expect(jobTemplate.merkle_branch.length).toBeGreaterThan(0);
        expect(jobTemplate.block.transactions[0].ins[0].witness[0]).toHaveLength(32);
        expect(service.getJobTemplateById('1')).toBe(jobTemplate);
        expect(rpc.getBlockTemplate).toHaveBeenCalledWith(addr(1));
    });

    it('should clear jobs when the block height changes', async () => {
        const service = create();
        const first = await service.buildTemplateFor(addr(1));
        service.addJob({ jobId: 'old-job', creation: Date.now() } as any);

        newBlock();
        const next = await service.buildTemplateFor(addr(1));

        expect(next.blockData.clearJobs).toBe(true);
        expect(service.getJobById('old-job')).toBeUndefined();
        expect(service.getJobTemplateById(first.blockData.id)).toBeUndefined();
        expect(service.getJobTemplateById(next.blockData.id)).toBe(next);
    });

    it('should not drop the templates of other addresses at the same height', async () => {
        const service = create();
        await service.buildTemplateFor(addr(1));
        newBlock();
        const a = await service.buildTemplateFor(addr(1));
        const b = await service.buildTemplateFor(addr(2));

        expect(a.blockData.clearJobs).toBe(true);
        expect(b.blockData.clearJobs).toBe(true); // the miner of address 2 has not seen this height yet
        expect(service.getJobTemplateById(a.blockData.id)).toBe(a);
        expect(service.getJobTemplateById(b.blockData.id)).toBe(b);
    });

    it('should age old jobs and templates after five minutes', async () => {
        const service = create({ TEMPLATE_SHARE_MS: '0' });
        await service.buildTemplateFor(addr(1));
        const oldCreation = Date.now() - (1000 * 60 * 11);
        service.jobs['old-job'] = { jobId: 'old-job', creation: oldCreation } as any;
        service.blocks['old-template'] = { blockData: { creation: oldCreation } } as any;

        const next = await service.buildTemplateFor(addr(1));

        expect(next.blockData.clearJobs).toBe(false);
        expect(service.getJobById('old-job')).toBeUndefined();
        expect(service.getJobTemplateById('old-template')).toBeUndefined();
        expect(service.getJobTemplateById(next.blockData.id)).toBe(next);
    });

    it('should increment job ids when jobs are added', () => {
        const service = create();
        expect(service.getNextId()).toBe('1');
        service.addJob({ jobId: '1', creation: Date.now() } as any);
        expect(service.getNextId()).toBe('2');
        expect(service.getJobById('1')).toEqual(expect.objectContaining({ jobId: '1' }));
    });

    describe('sharing', () => {
        it('serves several miners of one address from one call', async () => {
            const service = create();
            const templates = await Promise.all(Array.from({ length: 50 }, () => service.buildTemplateFor(addr(1))));

            expect(rpc.getBlockTemplate).toHaveBeenCalledTimes(1);
            expect(new Set(templates.map(t => t.blockData.id)).size).toBe(1);
        });

        it('asks again after a new block, within the sharing time', async () => {
            const service = create();
            await service.buildTemplateFor(addr(1));
            newBlock();
            const next = await service.buildTemplateFor(addr(1));

            expect(rpc.getBlockTemplate).toHaveBeenCalledTimes(2);
            expect(next.blockData.height).toBe(height);
        });

        it('does not keep a failed call', async () => {
            const service = create();
            rpc.getBlockTemplate.mockRejectedValueOnce(new Error('node down'));

            await expect(service.buildTemplateFor(addr(1))).rejects.toThrow('node down');
            await service.buildTemplateFor(addr(1));

            expect(rpc.getBlockTemplate).toHaveBeenCalledTimes(2);
        });
    });

    describe('batching', () => {
        it('serves many addresses from one getattestationbatch call', async () => {
            const service = create({ BATCH_WINDOW_MS: '20' });
            const addresses = Array.from({ length: 99 }, (_, n) => addr(n));
            const templates = await Promise.all(addresses.map(a => service.buildTemplateFor(a)));

            expect(rpc.getBatchTemplates).toHaveBeenCalledTimes(1);
            expect(rpc.getBatchTemplates.mock.calls[0][0]).toHaveLength(99);
            expect(rpc.getBlockTemplate).not.toHaveBeenCalled();
            expect(templates).toHaveLength(99);
            // the decoded transactions and the Merkle data are shared between the addresses
            expect(new Set(templates.map(t => t.block.transactions)).size).toBe(1);
            expect(new Set(templates.map(t => t.merkle_branch)).size).toBe(1);
            expect(new Set(templates.map(t => t.blockData.id)).size).toBe(99);
        });

        it('asks for an address once when several miners use it', async () => {
            const service = create({ BATCH_WINDOW_MS: '20' });
            await Promise.all([addr(1), addr(1), addr(2), addr(1)].map(a => service.buildTemplateFor(a)));

            expect(rpc.getBatchTemplates.mock.calls[0][0].sort()).toEqual([addr(1), addr(2)]);
        });

        it('falls back to one getblocktemplate per address when the batch is not available', async () => {
            const service = create({ BATCH_WINDOW_MS: '20' });
            rpc.getBatchTemplates.mockRejectedValue(new BatchUnavailableError('Method not found'));

            const templates = await Promise.all([addr(1), addr(2), addr(3)].map(a => service.buildTemplateFor(a)));
            expect(templates).toHaveLength(3);
            expect(rpc.getBlockTemplate).toHaveBeenCalledTimes(3);

            // and keeps asking one by one for a while, without trying the batch again
            newBlock();
            await service.buildTemplateFor(addr(4));
            expect(rpc.getBatchTemplates).toHaveBeenCalledTimes(1);
            expect(rpc.getBlockTemplate).toHaveBeenCalledTimes(4);
        });

        it('runs one batch call at a time and serves the miners that ask meanwhile together', async () => {
            const service = create({ BATCH_WINDOW_MS: '20' });
            let running = 0;
            let most = 0;
            rpc.getBatchTemplates.mockImplementation(async (addresses: string[]) => {
                running++;
                most = Math.max(most, running);
                await new Promise(r => setTimeout(r, 80));
                running--;
                const shared = MockRecording1.BLOCK_TEMPLATE.transactions.map(t => ({ ...t }));
                return Object.fromEntries(addresses.map(a => [a, templateAt(height, shared)]));
            });

            // miners connect over 200 ms, as after a restart of the pool
            const results: Promise<unknown>[] = [];
            for (let n = 0; n < 40; n++) {
                results.push(service.buildTemplateFor(addr(n)));
                await new Promise(r => setTimeout(r, 5));
            }
            await Promise.all(results);

            expect(most).toBe(1);
            expect(rpc.getBatchTemplates.mock.calls.length).toBeLessThan(8);
            expect(rpc.getBatchTemplates.mock.calls.flatMap(c => c[0])).toHaveLength(40);
        });

        it('asks again shortly when the node has no free batch slot', async () => {
            const service = create({ BATCH_WINDOW_MS: '20' });
            const answer = rpc.getBatchTemplates.getMockImplementation();
            rpc.getBatchTemplates.mockRejectedValueOnce(new BatchBusyError('getattestationbatch is busy, try again'));

            const templates = await Promise.all([addr(1), addr(2)].map(a => service.buildTemplateFor(a)));

            expect(templates).toHaveLength(2);
            expect(rpc.getBatchTemplates).toHaveBeenCalledTimes(2);
            expect(rpc.getBlockTemplate).not.toHaveBeenCalled();
        });

        it('passes on any other error to every miner that waits', async () => {
            const service = create({ BATCH_WINDOW_MS: '20' });
            rpc.getBatchTemplates.mockRejectedValue(new Error('node down'));

            const results = await Promise.allSettled([addr(1), addr(2)].map(a => service.buildTemplateFor(a)));

            expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
            expect(rpc.getBlockTemplate).not.toHaveBeenCalled();
        });
    });
});
