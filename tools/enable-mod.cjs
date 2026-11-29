'use strict';

/**
 * 把 online-dac-bridge 登记到 Folia 的 mod-system.json（等价于在模组面板里点「启用」）。
 *
 * Folia 把「用户确认启用」这件事绑定在模组目录的内容摘要上：摘要变了就撤销确认。
 * 这里复刻 Folia 自己的算法（electron/modSystem/modDigest.cjs）：
 *   sha256 over (相对路径 + "\0" + 文件内容 + "\0")，文件按 localeCompare 排序。
 *
 * 用法：
 *   node tools/enable-mod.cjs --dry-run                 只算摘要、不改文件
 *   node tools/enable-mod.cjs                           写入 mod-system.json
 *   node tools/enable-mod.cjs --mods "D:\Folia\mods"    指定模组目录
 *
 * 注意：Folia 运行时会在内存里持有这份配置并在退出时写回，所以必须先退出 Folia 再运行本脚本。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MOD_ID = 'online-dac-bridge';

const argOf = (flag, fallback) => {
    const i = process.argv.indexOf(flag);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const modsDir = argOf('--mods', path.join(process.env.APPDATA || '', 'Folia', 'mods'));
const dryRun = process.argv.includes('--dry-run');
const modDir = path.join(modsDir, MOD_ID);
const systemFile = path.join(path.dirname(modsDir), 'mod-system.json');

/** 与 Folia 的 modDigest.cjs 同一套遍历与摘要规则。 */
const computeModDigest = dirPath => {
    const files = [];
    const walk = (currentDir, prefix) => {
        const entries = fs.readdirSync(currentDir, { withFileTypes: true });
        entries.sort((left, right) => left.name.localeCompare(right.name));
        for (const entry of entries) {
            const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
            const absolute = path.join(currentDir, entry.name);
            if (entry.isSymbolicLink()) {
                files.push({ relative, link: fs.readlinkSync(absolute) });
            } else if (entry.isDirectory()) {
                walk(absolute, relative);
            } else if (entry.isFile()) {
                files.push({ relative, absolute });
            }
        }
    };
    walk(dirPath, '');
    files.sort((left, right) => left.relative.localeCompare(right.relative));

    const hash = crypto.createHash('sha256');
    for (const file of files) {
        hash.update(file.relative, 'utf8');
        hash.update('\u0000', 'utf8');
        if (file.link !== undefined) {
            hash.update('link:', 'utf8');
            hash.update(file.link, 'utf8');
        } else {
            hash.update(fs.readFileSync(file.absolute));
        }
        hash.update('\u0000', 'utf8');
    }
    return { digest: `sha256:${hash.digest('hex')}`, files: files.map(f => f.relative) };
};

const main = () => {
    if (!fs.existsSync(modDir)) {
        console.error(`找不到模组目录：${modDir}`);
        process.exit(2);
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(modDir, 'mod.json'), 'utf8'));
    const { digest, files } = computeModDigest(modDir);

    console.log(`模组        : ${manifest.name} v${manifest.version} (${manifest.id})`);
    console.log(`目录        : ${modDir}`);
    console.log(`文件        : ${files.join(', ')}`);
    console.log(`内容摘要    : ${digest}`);
    console.log(`配置文件    : ${systemFile}`);

    if (dryRun) {
        console.log('\n--dry-run：未写入。');
        return;
    }
    if (!fs.existsSync(systemFile)) {
        console.error('找不到 mod-system.json，先让 Folia 启动一次再退出。');
        process.exit(3);
    }

    const backup = `${systemFile}.bak-${Date.now()}`;
    fs.copyFileSync(systemFile, backup);
    console.log(`已备份      : ${backup}`);

    const system = JSON.parse(fs.readFileSync(systemFile, 'utf8'));
    system.mods = system.mods || {};
    system.mods.enabled = system.mods.enabled || {};
    system.mods.enabled[MOD_ID] = {
        enabled: true,
        digest,
        confirmedAt: new Date().toISOString(),
    };
    fs.writeFileSync(systemFile, `${JSON.stringify(system, null, '\t')}\n`, 'utf8');
    console.log(`已登记启用  : ${MOD_ID}（digest 与目录内容一致）`);
};

main();
