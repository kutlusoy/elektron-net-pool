import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';
import * as fs from 'node:fs';
import { BehaviorSubject, filter, shareReplay } from 'rxjs';
import * as bitcoinjs from 'bitcoinjs-lib';
import * as zmq from 'zeromq';

import { RpcBlockService } from '../ORM/rpc-block/rpc-block.service';
import { IBlockTemplate } from '../models/bitcoin-rpc/IBlockTemplate';
import { IMiningInfo } from '../models/bitcoin-rpc/IMiningInfo';
import { elektronNetworkByName } from '../utils/elektron-network';

const BATCH_CHUNK = 500;

// Response of the node RPC `getattestationbatch` (doc-elektron/guideline-attestation-batch-rpc.md in elektron-net).
export interface IBatchTemplate {
    tip: string;
    height: number;
    version: number;
    bits: string;
    target: string;
    curtime: number;
    mintime: number;
    coinbasevalue: number;
    coinbase_script_sig_prefix: string;
    witness_commitment_script: string;
    transactions: IBlockTemplate['transactions'];
    candidates: { attestation_script: string; coinbase_txid: string; coinbase_hex: string }[];
}

export class BatchUnavailableError extends Error {
}

// The node serves at most two batch calls at a time and refuses a third at once.
export class BatchBusyError extends Error {
}

// The template of one candidate in the shape of a getblocktemplate answer with `coinbaseaddress`:
// [0] is the attestation output, [1] the witness commitment, in this order.
export function templateFromBatch(batch: IBatchTemplate, candidate: IBatchTemplate['candidates'][number]): IBlockTemplate {
    return {
        version: batch.version,
        previousblockhash: batch.tip,
        transactions: batch.transactions,
        coinbasevalue: batch.coinbasevalue,
        target: batch.target,
        mintime: batch.mintime,
        curtime: batch.curtime,
        bits: batch.bits,
        height: batch.height,
        coinbase_script_sig_prefix: batch.coinbase_script_sig_prefix,
        coinbase_required_outputs: [
            { value: 0, scriptPubKey: candidate.attestation_script },
            { value: 0, scriptPubKey: batch.witness_commitment_script },
        ],
    } as IBlockTemplate;
}

@Injectable()
export class BitcoinRpcService implements OnModuleInit {

    private blockHeight = 0;
    private client: AxiosInstance;
    private rpcRequestId = 0;
    private _newBlock$: BehaviorSubject<IMiningInfo> = new BehaviorSubject(undefined);
    public newBlock$ = this._newBlock$.pipe(filter(block => block != null), shareReplay({ refCount: true, bufferSize: 1 }));

    constructor(
        private readonly configService: ConfigService,
        private rpcBlockService: RpcBlockService
    ) {
    }

    async onModuleInit() {
        // Prefer ELEKTRON_RPC_* env vars; fall back to legacy BITCOIN_RPC_* names so
        // existing deployments keep working during the rename.
        const cfg = (newKey: string, oldKey: string) =>
            this.configService.get(newKey) ?? this.configService.get(oldKey);

        const url = cfg('ELEKTRON_RPC_URL', 'BITCOIN_RPC_URL');
        let user = cfg('ELEKTRON_RPC_USER', 'BITCOIN_RPC_USER');
        let pass = cfg('ELEKTRON_RPC_PASSWORD', 'BITCOIN_RPC_PASSWORD');
        const port = parseInt(cfg('ELEKTRON_RPC_PORT', 'BITCOIN_RPC_PORT'));
        const timeout = parseInt(cfg('ELEKTRON_RPC_TIMEOUT', 'BITCOIN_RPC_TIMEOUT'));

        const cookiefile = cfg('ELEKTRON_RPC_COOKIEFILE', 'BITCOIN_RPC_COOKIEFILE');

        if (cookiefile != undefined && cookiefile != '') {
            const cookie = fs.readFileSync(cookiefile).toString().trim().split(':');

            user = cookie[0];
            pass = cookie[1];
        }

        const baseURL = this.buildRpcUrl(url, port);
        this.client = axios.create({
            baseURL,
            timeout,
            auth: {
                username: user,
                password: pass
            }
        });

        this.callRpc('getrpcinfo').then(() => {
            console.log('Elektron RPC connected');
        }, () => {
            console.error('Could not reach RPC host');
        });

        const zmqHost = cfg('ELEKTRON_ZMQ_HOST', 'BITCOIN_ZMQ_HOST');
        if (zmqHost) {
            console.log('Using ZMQ');
            const sock = new zmq.Subscriber;


            sock.connectTimeout = 1000;
            sock.events.on('connect', () => {
                console.log('ZMQ Connected');
            });
            sock.events.on('connect:retry', () => {
                console.log('ZMQ Unable to connect, Retrying');
            });

            sock.connect(zmqHost);
            sock.subscribe('rawblock');
            // Don't await this, otherwise it will block the rest of the program
            this.listenForNewBlocks(sock);
            await this.pollMiningInfo();

        } else {
            // Without ZMQ a new block is noticed by polling; the interval is the average
            // delay of half of it before miners get the new job (stale work in between).
            const configured = parseInt(this.configService.get<string>('BLOCK_POLL_INTERVAL_MS'), 10);
            const pollMs = Number.isFinite(configured) ? Math.max(50, configured) : 500;
            setInterval(this.pollMiningInfo.bind(this), pollMs);
        }
    }

    private async listenForNewBlocks(sock: zmq.Subscriber) {
        for await (const [topic, msg] of sock) {
            console.log("New Block");
            await this.pollMiningInfo();
        }
    }

    public async pollMiningInfo() {
        const miningInfo = await this.getMiningInfo();
        if (miningInfo != null && miningInfo.blocks > this.blockHeight) {
            console.log("block height change");
            this._newBlock$.next(miningInfo);
            this.blockHeight = miningInfo.blocks;
        }
    }

    private async waitForBlock(blockHeight: number): Promise<IBlockTemplate> {
        while (true) {
            await new Promise(r => setTimeout(r, 100));

            const block = await this.rpcBlockService.getBlock(blockHeight);
            if (block != null && block.data != null) {
                return Promise.resolve(JSON.parse(block.data));
            }
        }
    }

    // Elektron Net: the node computes the per-block UTXO attestation hash against
    // the template's coinbase, which uses the address passed in `coinbaseaddress`.
    // The pool must request a separate template per miner payout address —
    // otherwise the submitted coinbase output won't match the template and the
    // node rejects the block with `bad-utxo-attestation`. A single template
    // cannot be shared across miners as in plain Bitcoin pools.
    public async getBlockTemplate(coinbaseAddress: string): Promise<IBlockTemplate> {
        if (!coinbaseAddress) {
            throw new Error('getBlockTemplate requires coinbaseAddress for Elektron Net UTXO attestation');
        }
        let result: IBlockTemplate;
        try {
            result = await this.limitedTemplateCall(() => this.loadBlockTemplateRetrying(coinbaseAddress));
        } catch (e) {
            console.error('Error getblocktemplate:', e.message);
            throw new Error('Error getblocktemplate');
        }
        return result;
    }

    // The node serves a few RPC calls at a time (-rpcthreads) and queues a few more (-rpcworkqueue); the
    // rest is refused with HTTP 503. Hundreds of miners asking at once would be refused, so the pool
    // keeps at most TEMPLATE_RPC_CONCURRENCY calls in flight and asks again when the node still says 503.
    private templateInFlight = 0;
    private templateWaiting: (() => void)[] = [];
    private readonly templateConcurrency = Math.max(1, parseInt(process.env.TEMPLATE_RPC_CONCURRENCY ?? '8', 10) || 8);

    private async limitedTemplateCall<T>(call: () => Promise<T>): Promise<T> {
        if (this.templateInFlight >= this.templateConcurrency) {
            await new Promise<void>(resolve => this.templateWaiting.push(resolve));
        } else {
            this.templateInFlight++;
        }
        try {
            return await call();
        } finally {
            const next = this.templateWaiting.shift();
            if (next) {
                next(); // the slot passes on to the next waiting call
            } else {
                this.templateInFlight--;
            }
        }
    }

    private async loadBlockTemplateRetrying(coinbaseAddress: string): Promise<IBlockTemplate> {
        for (let attempt = 0; ; attempt++) {
            try {
                return await this.loadBlockTemplate(coinbaseAddress);
            } catch (e) {
                const refused = /status code 503|work queue depth/i.test(String(e?.message ?? e));
                if (!refused || attempt >= 8) {
                    throw e;
                }
                await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
            }
        }
    }

    // Elektron Net: templates for many payout addresses from one `getattestationbatch` call
    // (500 addresses per call). The node builds one template and one coinbase variant per
    // address; every returned template shares the same `transactions` array, so a pool with many
    // solo miners holds and decodes the transactions of a block once, not once per miner.
    // Throws BatchUnavailableError when the node cannot serve the call (older node, node still
    // syncing); the caller then asks for the templates one by one.
    public async getBatchTemplates(addresses: string[]): Promise<{ [address: string]: IBlockTemplate }> {
        const network = elektronNetworkByName(this.configService.get<string>('NETWORK'));
        const out: { [address: string]: IBlockTemplate } = {};
        for (let i = 0; i < addresses.length; i += BATCH_CHUNK) {
            const chunk = addresses.slice(i, i + BATCH_CHUNK);
            const accounts: { address: string; script: string }[] = [];
            for (const address of chunk) {
                try {
                    accounts.push({ address, script: bitcoinjs.address.toOutputScript(address, network).toString('hex') });
                } catch (e) {
                    console.warn(`Invalid payout address ${address}: ${e?.message ?? e}`);
                }
            }
            if (accounts.length === 0) {
                continue;
            }
            let batch: IBatchTemplate;
            try {
                batch = await this.callRpc<IBatchTemplate>('getattestationbatch', [{ candidates: accounts.map(a => ({ outputs: [{ scriptPubKey: a.script }] })) }]);
            } catch (e) {
                const message = String(e?.message ?? e);
                if (/is busy/i.test(message)) {
                    throw new BatchBusyError(message);
                }
                if (e?.code === -32601 || /unsupported-height|still syncing/i.test(message)) {
                    throw new BatchUnavailableError(message);
                }
                throw e;
            }
            if (batch?.candidates?.length !== accounts.length) {
                throw new Error(`getattestationbatch returned ${batch?.candidates?.length} candidates for ${accounts.length} addresses`);
            }
            accounts.forEach((a, n) => {
                out[a.address] = templateFromBatch(batch, batch.candidates[n]);
            });
        }
        return out;
    }

    private async loadBlockTemplate(coinbaseAddress: string) {

        let blockTemplate: IBlockTemplate;
        while (blockTemplate == null) {
            blockTemplate = await this.callRpc<IBlockTemplate>('getblocktemplate', [
                {
                    rules: ['segwit'],
                    mode: 'template',
                    capabilities: ['serverlist', 'proposal'],
                    coinbaseaddress: coinbaseAddress
                }
            ]);
        }

        return blockTemplate;
    }

    public async getMiningInfo(): Promise<IMiningInfo> {
        try {
            return await this.callRpc<IMiningInfo>('getmininginfo');
        } catch (e) {
            console.error('Error getmininginfo', e.message);
            return null;
        }

    }

    public async SUBMIT_BLOCK(hexdata: string): Promise<string> {
        let response: string = 'unknown';
        try {
            response = await this.callRpc<string>('submitblock', [hexdata]);
            if (response == null) {
                response = 'SUCCESS!';
            }
            console.log(`BLOCK SUBMISSION RESPONSE: ${response}`);
            console.log(hexdata);
            console.log(JSON.stringify(response));
        } catch (e) {
            response = e;
            console.log(`BLOCK SUBMISSION RESPONSE ERROR: ${e}`);
        }
        return response;

    }

    private async callRpc<T>(method: string, params: unknown[] = []): Promise<T> {
        let response;
        try {
            response = await this.client.post('', {
                jsonrpc: '1.0',
                id: ++this.rpcRequestId,
                method,
                params
            });
        } catch (e) {
            // The node answers an RPC error with HTTP 500; axios throws on that and hides the JSON-RPC
            // error (code and message) that callers such as the batch template call depend on.
            if (e?.response?.data?.error != null) {
                throw e.response.data.error;
            }
            throw e;
        }

        if (response.data.error != null) {
            throw response.data.error;
        }

        return response.data.result;
    }

    private buildRpcUrl(url: string, port: number): string {
        const normalizedUrl = /^https?:\/\//i.test(url) ? url : `http://${url}`;
        const rpcUrl = new URL(normalizedUrl);
        if (Number.isFinite(port) && port > 0) {
            rpcUrl.port = port.toString();
        }
        return rpcUrl.toString();
    }
}
