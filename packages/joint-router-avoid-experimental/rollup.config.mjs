import packageJson from './package.json' with { type: 'json' };
import banner from 'rollup-plugin-banner2';
import terser from '@rollup/plugin-terser';
import { nodeResolve } from '@rollup/plugin-node-resolve';

// JointJS banner.
// - see `joint-core/grunt/resources/banner.js`
const today = new Date();
const formattedDate = `${today.toLocaleDateString('en-US', { year: 'numeric' })}-${today.toLocaleDateString('en-US', { month: '2-digit' })}-${today.toLocaleDateString('en-US', { day: '2-digit' })}`;
const bannerText = `/*! ${packageJson.title} v${packageJson.version} (${formattedDate}) - ${packageJson.description}\n\nThis Source Code Form is subject to the terms of the Mozilla Public\nLicense, v. 2.0. If a copy of the MPL was not distributed with this\nfile, You can obtain one at http://mozilla.org/MPL/2.0/.\n*/\n\n`;

const umdOutput = {
    format: 'umd',
    name: 'joint.routers.avoidExperimental',
    extend: true,
    // The embedded engine binary is imported on demand (see
    // `src/engine/loadEngine.mts`); a UMD bundle is a single file.
    inlineDynamicImports: true,
    globals: {
        '@joint/core': 'joint'
    },
};

export default [
    {
        input: ['./dist/esm/index.mjs'],
        external: [
            '@joint/core'
        ],
        output: [
            {
                ...umdOutput,
                file: 'dist/umd/index.js',
                plugins: [
                    banner(() => bannerText)
                ]
            },
            {
                ...umdOutput,
                file: 'dist/umd/index.min.js',
                plugins: [
                    terser({ format: { ascii_only: true }}),
                    banner(() => bannerText)
                ]
            },
        ],
        plugins: [
            nodeResolve({
                preferBuiltins: false
            })
        ]
    }
];
