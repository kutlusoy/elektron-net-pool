import * as bitcoinjs from 'bitcoinjs-lib';

// Elektron Net network parameters.
// Bech32 HRP `be` is the only mandatory deviation from Bitcoin documented in
// doc-elektron/BITCOIN_CORE_DIFF.md (§7). pubKeyHash/scriptHash/wif are kept
// at the Bitcoin defaults because §5.4 of the diff notes that address logic is
// unchanged. If a future Elektron release adjusts these prefixes, update here.
export const elektronMainnet: bitcoinjs.networks.Network = {
    messagePrefix: '\x18Elektron Signed Message:\n',
    bech32: 'be',
    bip32: {
        public: 0x0488b21e,
        private: 0x0488ade4,
    },
    pubKeyHash: 0x00,
    scriptHash: 0x05,
    wif: 0x80,
};

// Testnet variant (Testnet and Testnet4). The node's test chains use the Bech32 HRP
// `tbe` (`bech32_hrp` in src/kernel/chainparams.cpp), so addresses of Bitcoin's
// `tb` testnet are not accepted. This MUST match the node exactly.
export const elektronTestnet: bitcoinjs.networks.Network = {
    messagePrefix: '\x18Elektron Signed Message:\n',
    bech32: 'tbe',
    bip32: {
        public: 0x043587cf,
        private: 0x04358394,
    },
    pubKeyHash: 0x6f,
    scriptHash: 0xc4,
    wif: 0xef,
};

// Regtest variant for local Elektron development chains. The node's own
// regtest chain params (src/kernel/chainparams.cpp, CRegTestParams) use
// `bech32_hrp = "rbe"`, which differs from Bitcoin's `bcrt`. This MUST match
// that value exactly: any other HRP here makes the pool reject addresses the
// node's own wallet generates (and vice versa).
export const elektronRegtest: bitcoinjs.networks.Network = {
    messagePrefix: '\x18Elektron Signed Message:\n',
    bech32: 'rbe',
    bip32: {
        public: 0x043587cf,
        private: 0x04358394,
    },
    pubKeyHash: 0x6f,
    scriptHash: 0xc4,
    wif: 0xef,
};

// The network of a NETWORK setting ("mainnet", "testnet", "testnet4", "regtest", or an upstream Bitcoin
// network for tests against a Bitcoin Core node).
export function elektronNetworkByName(name: string): bitcoinjs.networks.Network {
    switch (name) {
        case 'mainnet': return elektronMainnet;
        case 'testnet4':
        case 'testnet': return elektronTestnet;
        case 'regtest': return elektronRegtest;
        case 'bitcoin-mainnet': return bitcoinjs.networks.bitcoin;
        case 'bitcoin-testnet': return bitcoinjs.networks.testnet;
        case 'bitcoin-regtest': return bitcoinjs.networks.regtest;
        default: throw new Error('Invalid network configuration');
    }
}
