import { Injectable } from '@nestjs/common';
import * as bitcoinjs from 'bitcoinjs-lib';
import * as merkle from 'merkle-lib';
import * as merkleProof from 'merkle-lib/proof';

import { MiningJob } from '../models/MiningJob';
import { IBlockTemplate } from '../models/bitcoin-rpc/IBlockTemplate';
import { BatchBusyError, BatchUnavailableError, BitcoinRpcService } from './bitcoin-rpc.service';

export interface IJobTemplate {

    block: bitcoinjs.Block;
    merkle_branch: string[];
    // Elektron Net: required coinbase outputs (UTXO attestation + witness commitment),
    // passed through verbatim from getblocktemplate. Optional so legacy/Bitcoin
    // templates without this field still work (falls back to block.witnessCommit).
    coinbase_required_outputs?: { value: number; scriptPubKey: Buffer }[];
    coinbase_script_sig_prefix?: Buffer;
    blockData: {
        id: string,
        creation: number,
        coinbasevalue: number;
        networkDifficulty: number;
        height: number;
        clearJobs: boolean;
    };
}

interface DecodedParts {
    transactions: bitcoinjs.Transaction[];
    merkleRoot: Buffer;
    merkle_branch: string[];
    witnessCommit: Buffer;
}

@Injectable()
export class StratumV1JobsService {

    public latestJobId: number = 1;
    public latestJobTemplateId: number = 1;

    public jobs: { [jobId: string]: MiningJob } = {};

    public blocks: { [id: string]: IJobTemplate } = {};

    // Track the tip height the last template was fetched at, per miner address.
    // Used by clients to decide whether to clear active jobs when a new template
    // arrives at a higher height.
    private lastTemplateHeightByAddress: { [address: string]: number } = {};
    private latestTemplateHeight = -1;

    // One template per coinbase address is shared by all miners with that address within
    // TEMPLATE_SHARE_MS, and by all that ask while a fetch is in flight.
    private sharedTemplates: { [address: string]: { fetchedAt: number; promise: Promise<IJobTemplate> } } = {};
    private readonly shareMs: number = Math.max(0, parseInt(process.env.TEMPLATE_SHARE_MS ?? '1000', 10) || 0);

    // Miners with different addresses ask within BATCH_WINDOW_MS of each other (a new block makes
    // all of them ask at once): their templates come from one `getattestationbatch` call. The
    // node builds the template once and one coinbase with its attestation per address. With full
    // post-quantum blocks one `getblocktemplate` answer is about 7.7 MB, so one call per miner
    // and block would load the node and this process N times. 0 turns the batching off.
    private readonly batchWindowMs: number = Math.max(0, parseInt(process.env.BATCH_WINDOW_MS ?? '20', 10) || 0);
    private queue = new Map<string, { resolve: (t: IBlockTemplate) => void; reject: (e: unknown) => void }[]>();
    private queueTimer: NodeJS.Timeout | undefined;
    private flushing = false;
    private batchRetryAt = 0;

    // The decoded transactions and the Merkle data of a template are the same for every address of one
    // batch (the coinbase is a placeholder here), so they are computed once per `transactions` array.
    private decoded = new WeakMap<object, DecodedParts>();

    constructor(
        private readonly bitcoinRpcService: BitcoinRpcService
    ) {
        // A new tip makes every cached template stale. This subscription is made before
        // those of the miners, so the cache is empty when they refresh.
        this.bitcoinRpcService.newBlock$?.subscribe(() => {
            this.sharedTemplates = {};
        });
    }

    // Elektron Net: build a job template for a miner payout address. The node-side UTXO
    // attestation hash is bound to the coinbase the node assumed at template time, so the
    // template needs the `coinbaseaddress` of the coinbase that is submitted.
    public async buildTemplateFor(coinbaseAddress: string): Promise<IJobTemplate> {
        const now = Date.now();
        const hit = this.sharedTemplates[coinbaseAddress];
        if (hit && now - hit.fetchedAt < this.shareMs) {
            return hit.promise;
        }
        const promise = this.fetchTemplateFor(coinbaseAddress);
        this.sharedTemplates[coinbaseAddress] = { fetchedAt: now, promise };
        try {
            return await promise;
        } catch (e) {
            if (this.sharedTemplates[coinbaseAddress]?.promise === promise) {
                delete this.sharedTemplates[coinbaseAddress];
            }
            throw e;
        }
    }

    private requestTemplate(address: string): Promise<IBlockTemplate> {
        if (this.batchWindowMs === 0 || Date.now() < this.batchRetryAt) {
            return this.bitcoinRpcService.getBlockTemplate(address);
        }
        return new Promise((resolve, reject) => {
            const waiters = this.queue.get(address) ?? [];
            waiters.push({ resolve, reject });
            this.queue.set(address, waiters);
            this.scheduleFlush(this.batchWindowMs);
        });
    }

    // One batch call at a time: the node serves at most two and refuses further ones, and the miners that
    // ask while a call is running are served together by the next one (the batching happens by itself).
    private scheduleFlush(delayMs: number) {
        if (this.flushing || this.queueTimer || this.queue.size === 0) {
            return;
        }
        this.queueTimer = setTimeout(() => this.flushQueue(), delayMs);
    }

    private async flushQueue() {
        const batch = this.queue;
        this.queue = new Map();
        this.queueTimer = undefined;
        this.flushing = true;
        const addresses = [...batch.keys()];
        try {
            const templates = await this.bitcoinRpcService.getBatchTemplates(addresses);
            for (const [address, waiters] of batch) {
                const template = templates[address];
                waiters.forEach(w => template ? w.resolve(template) : w.reject(new Error(`no template for ${address}`)));
            }
        } catch (e) {
            if (e instanceof BatchBusyError) {
                // Another consumer of the node holds the batch slots: ask again shortly.
                for (const [address, waiters] of batch) {
                    const queued = this.queue.get(address) ?? [];
                    this.queue.set(address, [...waiters, ...queued]);
                }
                this.flushing = false;
                this.scheduleFlush(50);
                return;
            }
            if (e instanceof BatchUnavailableError) {
                // An older node or one that is still syncing: ask one by one for a while.
                this.batchRetryAt = Date.now() + 60_000;
                console.warn(`getattestationbatch is not available (${e.message}); using one getblocktemplate per address for 60 s`);
                for (const [address, waiters] of batch) {
                    this.bitcoinRpcService.getBlockTemplate(address).then(
                        t => waiters.forEach(w => w.resolve(t)),
                        err => waiters.forEach(w => w.reject(err)));
                }
            } else {
                for (const waiters of batch.values()) {
                    waiters.forEach(w => w.reject(e));
                }
            }
        }
        this.flushing = false;
        this.scheduleFlush(0);
    }

    private decodedParts(blockTemplate: IBlockTemplate): DecodedParts {
        const known = this.decoded.get(blockTemplate.transactions);
        if (known) {
            return known;
        }
        const transactions = blockTemplate.transactions.map(t => bitcoinjs.Transaction.fromHex(t.data));

        // Placeholder coinbase so the Merkle branch computation has the right shape;
        // the real coinbase is built per-job in MiningJob.
        const tempCoinbaseTx = new bitcoinjs.Transaction();
        tempCoinbaseTx.version = 2;
        tempCoinbaseTx.addInput(Buffer.alloc(32, 0), 0xffffffff, 0xffffffff);
        tempCoinbaseTx.ins[0].witness = [Buffer.alloc(32, 0)];
        transactions.unshift(tempCoinbaseTx);

        const transactionBuffers = transactions.map(tx => tx.getHash(false));

        const merkleTree = merkle(transactionBuffers, bitcoinjs.crypto.hash256);
        const merkleBranches: Buffer[] = merkleProof(merkleTree, transactionBuffers[0]).filter(h => h != null);
        const merkleRoot = merkleBranches.pop();
        const parts: DecodedParts = {
            transactions,
            merkleRoot,
            merkle_branch: merkleBranches.slice(1, merkleBranches.length).map(b => b.toString('hex')),
            witnessCommit: bitcoinjs.Block.calculateMerkleRoot(transactions, true),
        };
        this.decoded.set(blockTemplate.transactions, parts);
        return parts;
    }

    private async fetchTemplateFor(coinbaseAddress: string): Promise<IJobTemplate> {
        const blockTemplate = await this.requestTemplate(coinbaseAddress);

        const currentTime = Math.floor(new Date().getTime() / 1000);
        const timestamp = blockTemplate.mintime > currentTime ? blockTemplate.mintime : currentTime;

        const previousHeight = this.lastTemplateHeightByAddress[coinbaseAddress] ?? 0;
        const clearJobs = previousHeight !== blockTemplate.height;
        this.lastTemplateHeightByAddress[coinbaseAddress] = blockTemplate.height;

        const requiredOutputs = (blockTemplate.coinbase_required_outputs ?? []).map(o => ({
            value: o.value,
            scriptPubKey: Buffer.from(o.scriptPubKey, 'hex'),
        }));
        const scriptSigPrefix = blockTemplate.coinbase_script_sig_prefix
            ? Buffer.from(blockTemplate.coinbase_script_sig_prefix, 'hex')
            : undefined;

        const parts = this.decodedParts(blockTemplate);
        const block = new bitcoinjs.Block();
        block.merkleRoot = parts.merkleRoot;
        const merkle_branch = parts.merkle_branch;

        block.prevHash = this.convertToLittleEndian(blockTemplate.previousblockhash);
        block.version = blockTemplate.version;
        block.bits = parseInt(blockTemplate.bits, 16);
        block.timestamp = timestamp;
        block.transactions = parts.transactions;
        block.witnessCommit = parts.witnessCommit;

        const id = this.getNextTemplateId();
        this.latestJobTemplateId++;

        const jobTemplate: IJobTemplate = {
            block,
            merkle_branch,
            coinbase_required_outputs: requiredOutputs,
            coinbase_script_sig_prefix: scriptSigPrefix,
            blockData: {
                id,
                creation: new Date().getTime(),
                coinbasevalue: blockTemplate.coinbasevalue,
                networkDifficulty: this.calculateNetworkDifficulty(parseInt(blockTemplate.bits, 16)),
                height: blockTemplate.height,
                clearJobs
            }
        };

        if (blockTemplate.height !== this.latestTemplateHeight) {
            // A new tip means every active job is stale (different prev hash / attestation).
            // Only the first template of a new height does this: with one template per payout
            // address, the template of every further address of the same height must not
            // remove the jobs and templates the miners of the other addresses already hold.
            this.latestTemplateHeight = blockTemplate.height;
            this.blocks = {};
            this.jobs = {};
        } else {
            const now = new Date().getTime();
            for (const templateId in this.blocks) {
                if (now - this.blocks[templateId].blockData.creation > (1000 * 60 * 5)) {
                    delete this.blocks[templateId];
                }
            }
            for (const jobId in this.jobs) {
                if (now - this.jobs[jobId].creation > (1000 * 60 * 5)) {
                    delete this.jobs[jobId];
                }
            }
        }
        this.blocks[id] = jobTemplate;

        return jobTemplate;
    }

    private calculateNetworkDifficulty(nBits: number) {
        const mantissa: number = nBits & 0x007fffff;       // Extract the mantissa from nBits
        const exponent: number = (nBits >> 24) & 0xff;       // Extract the exponent from nBits

        const target: number = mantissa * Math.pow(256, (exponent - 3));   // Calculate the target value

        const maxTarget = Math.pow(2, 208) * 65535; // Easiest target (max_target)
        const difficulty: number = maxTarget / target;    // Calculate the difficulty

        return difficulty;
    }

    private convertToLittleEndian(hash: string): Buffer {
        const bytes = Buffer.from(hash, 'hex');
        Array.prototype.reverse.call(bytes);
        return bytes;
    }

    public getJobTemplateById(jobTemplateId: string): IJobTemplate | null {
        return this.blocks[jobTemplateId];
    }

    public addJob(job: MiningJob) {
        this.jobs[job.jobId] = job;
        this.latestJobId++;
    }

    public getJobById(jobId: string) {
        return this.jobs[jobId];
    }

    public getNextTemplateId() {
        return this.latestJobTemplateId.toString(16);
    }
    public getNextId() {
        return this.latestJobId.toString(16);
    }

}
