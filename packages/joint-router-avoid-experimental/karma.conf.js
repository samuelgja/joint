const puppeteer = require('puppeteer');

module.exports = async function(config) {
    // Karma's ChromeHeadless launcher starts the browser at `CHROME_BIN` - the one
    // Puppeteer installs, whose path it only resolves asynchronously
    process.env.CHROME_BIN = await puppeteer.executablePath();

    config.set({
        basePath: '.',
        files: [
            './node_modules/@joint/core/build/joint.js',
            './dist/umd/index.js',
            // The ES module build, for the tests that spawn the routing
            // Worker: it loads straight from these files, no bundler involved.
            { pattern: './dist/esm/**/*', included: false, served: true, watched: false },

            // The suite of `@joint/router-avoid`, run as it is against this
            // package - see `test/routerAvoidSuite.js`.
            './test/routerAvoidSuite.js',
            { pattern: '../joint-router-avoid/test/index.js', type: 'module' },

            { pattern: './test/engineSession.js', type: 'module' },
            { pattern: './test/index.js', type: 'module' },
            { pattern: './test/transition.js', type: 'module' }
        ],
        singleRun: true,
        client: {
            // `TEST_ENGINE=libavoid` runs the suite of `@joint/router-avoid`
            // on the libavoid engine instead of the default one, see
            // `test/routerAvoidSuite.js`. This package's own tests run on
            // every engine either way.
            engine: process.env.TEST_ENGINE
        },
        frameworks: ['qunit'],
        plugins: [
            'karma-qunit',
            'karma-coverage',
            'karma-chrome-launcher'
        ],
        reporters: ['progress', 'coverage'],
        browsers: ['ChromeHeadless_custom'],
        customLaunchers: {
            ChromeHeadless_custom: {
                base: 'ChromeHeadless',
                flags: [
                    // --no-sandbox needed for Jenkins build
                    '--no-sandbox',
                    '--headless',
                    '--disable-gpu',
                    '--disable-dev-shm-usage',
                    // Keep macOS from asking for the keychain password on launch
                    '--use-mock-keychain'
                ]
            }
        },
        exclude: [],
        preprocessors: {
            './dist/umd/index.js': ['coverage']
        },
        coverageReporter: {
            // specify a common output directory
            dir: 'coverage/',
            reporters: [
                // reporters not supporting the `file` property
                { type: 'html', subdir: 'report-html' },
                { type: 'text-summary' }
            ]
        }
    });
};
