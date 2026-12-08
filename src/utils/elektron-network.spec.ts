import * as bitcoinjs from 'bitcoinjs-lib';

import { elektronMainnet, elektronRegtest, elektronTestnet } from './elektron-network';

describe('Elektron Net networks', () => {
    const program = Buffer.alloc(20, 7);

    it.each([
        ['mainnet', 'be', elektronMainnet],
        ['testnet', 'tbe', elektronTestnet],
        ['testnet4', 'tbe', elektronTestnet],
        ['regtest', 'rbe', elektronRegtest],
    ])('%s uses the HRP %s', (_name, hrp, network) => {
        const address = bitcoinjs.address.toBech32(program, 0, hrp);
        expect(address.startsWith(`${hrp}1`)).toBe(true);
        expect(bitcoinjs.address.toOutputScript(address, network)).toBeDefined();
    });

    it('rejects the Bitcoin test network prefixes', () => {
        const bitcoinTestnet = bitcoinjs.address.toBech32(program, 0, 'tb');
        const bitcoinRegtest = bitcoinjs.address.toBech32(program, 0, 'bcrt');
        expect(() => bitcoinjs.address.toOutputScript(bitcoinTestnet, elektronTestnet)).toThrow();
        expect(() => bitcoinjs.address.toOutputScript(bitcoinRegtest, elektronRegtest)).toThrow();
    });
});
