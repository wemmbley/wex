const path = require('path');
const fs = require('fs');

function mergeMdPlugin(options = {}) {
    const { src, output, enabled } = options;
    if (!enabled) return null;

    return {
        name: 'merge-md-plugin',
        buildStart() {
            try {
                const files = fs.readdirSync(src)
                    .filter(file => file.endsWith('.md'))
                    .sort();

                const content = files
                    .map(file => fs.readFileSync(path.join(src, file), 'utf-8'))
                    .join('\n\n');

                fs.mkdirSync(path.dirname(output), { recursive: true });
                fs.writeFileSync(output, content, 'utf-8');

                console.log(`Merged ${files.length} MD files into ${output}`);
            } catch (err) {
                this.error(err);
            }
        }
    };
}

module.exports = (env = {}) => {
    const docs = !!env.docs;
    const dist = path.join(__dirname, 'dist');

    // Rolldown передаёт в globals уже разрешённый абсолютный путь.
    // Поэтому сначала ищем точное совпадение, затем совпадение по имени файла.
    const makeGlobals = (externals) => (id) => {
        if (externals[id]) return externals[id];

        const base = id.split(/[\\/]/).pop();
        const key = Object.keys(externals).find(k => k.split('/').pop() === base);

        return key ? externals[key] : undefined;
    };

    const createConfig = ({
                              entry,
                              filename,
                              library,
                              externals = {},
                              minimize = false,
                              plugins = [],
                              outputDir = dist,
                          }) => ({
        input: path.join(__dirname, entry),

        output: {
            dir: outputDir,
            entryFileNames: minimize
                ? filename.replace('.js', '.min.js')
                : filename,

            format: library ? 'umd' : 'es',
            name: library,
            exports: 'named',
            globals: makeGlobals(externals),
            minify: minimize,
        },

        external: Object.keys(externals),
        plugins: [...plugins],

        transform: {
            oxc: true,
        }
    });

    const coreExternals = {
        jquery: 'jQuery'
    };

    // ---------- Ядро ----------

    const coreBundle = createConfig({
        entry: 'src/index.js',
        filename: 'wex.js',
        library: 'jqvm',
        externals: coreExternals,
        plugins: [
            mergeMdPlugin({
                src: path.join(__dirname, 'education/Книга'),
                output: path.join(__dirname, 'education/AI.txt'),
                enabled: docs,
            })
        ]
    });

    const coreMin = createConfig({
        entry: 'src/index.js',
        filename: 'wex.js',
        library: 'jqvm',
        externals: coreExternals,
        minimize: true,
    });

    // ---------- Генерация конфигураций плагинов ----------

    // entryFile позволяет использовать исходник с именем,
    // отличающимся от имени итогового бандла.
    // Например: router.js -> wex-router.js.
    const createPluginConfigs = (
        entryPath,
        filename,
        library,
        externals = {},
        entryFile = filename
    ) => {
        const options = {
            entry: `src/plugins/${entryPath}/${entryFile}.js`,
            filename: `${filename}.js`,
            library,
            externals,
            outputDir: path.join(dist, 'plugins'),
        };

        return [
            createConfig(options),
            createConfig({ ...options, minimize: true }),
        ];
    };

    // ---------- Плагины ----------

    const docConfigs = createPluginConfigs(
        'editor',
        'wex-doc',
        'WexDoc',
        { '../wex.js': 'jqvm' }
    );

    const editorConfigs = createPluginConfigs(
        'editor',
        'wex-editor',
        'WexEditor',
        {
            '../wex.js': 'jqvm',
            'wex-doc.js': 'WexDoc'
        }
    );

    const datatable = createPluginConfigs('datatable', 'wex-datatable');
    const datepicker = createPluginConfigs('datepicker', 'wex-datepicker');
    const select = createPluginConfigs('smart-select', 'wex-smart-select');
    const gallery = createPluginConfigs('carousel', 'wex-carousel');
    const dropzone = createPluginConfigs('dropzone', 'wex-dropzone');
    const highlighter = createPluginConfigs('highlighter', 'wex-code', 'WexCode');

    const imageEditor = createPluginConfigs(
        'image-editor',
        'wex-image-editor',
        'WexImageEditor'
    );

    const draggable = createPluginConfigs('draggable', 'wex-draggable');
    const monsterMenu = createPluginConfigs('monster-menu', 'wex-monster-menu');

    // ---------- Router ----------

    // Ядро и $wire берутся из глобала jqvm.
    // Используется общий экземпляр основного движка.
    const router = createPluginConfigs(
        'router',
        'wex-router',
        'WexRouter',
        {
            '../../wex.js': 'jqvm',
            '../../wire.js': 'jqvm',
        },
        'router'
    );

    // ---------- Monitoring ----------

    const monitoringTracker = createPluginConfigs(
        'monitoring',
        'wex-monitoring-tracker',
        'WexMonitoring'
    );

    const monitoringViewer = createPluginConfigs(
        'monitoring',
        'wex-monitoring-viewer',
        'WexMonitoringViewer'
    );

    // ---------- Итоговая сборка ----------

    return [
        coreBundle,
        coreMin,

        ...docConfigs,
        ...editorConfigs,

        ...datatable,
        ...datepicker,
        ...select,
        ...gallery,
        ...dropzone,
        ...highlighter,
        ...imageEditor,
        ...draggable,
        ...monsterMenu,

        ...monitoringTracker,
        ...monitoringViewer,

        ...router,
    ];
};