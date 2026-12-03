module.exports = {
    testEnvironment: 'node',
    moduleNameMapper: {
        '^@joint/ssr$': '<rootDir>/../../src/index.ts',
        '^@joint/ssr/install$': '<rootDir>/../../src/install.ts',
        '^@joint/ssr/flag$': '<rootDir>/../../src/flag.ts',
    },
    transformIgnorePatterns: ['node_modules/(?!(@joint/|happy-dom/))'],
};
