/*
    Copyright (c) 2021-2026, Adrian Dusa
    All rights reserved.

    License: Academic Non-Commercial License (see LICENSE file for details).
    SPDX-License-Identifier: LicenseRef-ANCL-AdrianDusa
*/
import { ipcRenderer } from 'electron';
import * as path from 'path';
import { formats, outputExtensions, Format, Variable, ConversionOptions, SourcePreview } from './library/formats';
import { version as appVersion } from '../package.json';

type AppUpdateState = {
    mode: 'available' | 'downloading' | 'downloaded' | 'hidden';
    percent: number;
    version: string;
};

window.addEventListener('DOMContentLoaded', () => {
    const appVersionElement = document.getElementById('appVersion');
    if (appVersionElement) {
        appVersionElement.textContent = appVersion;
    }

    document.getElementById('gotoRODA')?.addEventListener('click', () => {
        ipcRenderer.send('gotoRODA');
    });

    const updateButton = document.getElementById('app-update-button') as HTMLButtonElement | null;
    const updateLabel = updateButton?.querySelector('.update-label') as HTMLSpanElement | null;
    updateButton?.addEventListener('click', () => {
        const mode = updateButton.dataset.updateMode;
        if (mode === 'available' || mode === 'downloaded') {
            ipcRenderer.send('app-update-action');
        }
    });

    ipcRenderer.on('app-update-state', (_event, payload: AppUpdateState) => {
        if (!updateButton || !payload) {
            return;
        }

        updateButton.dataset.updateMode = payload.mode;

        if (payload.mode === 'hidden') {
            updateButton.classList.add('d-none');
            updateButton.removeAttribute('aria-disabled');
            return;
        }

        let tooltip = 'Quit application to update';

        if (payload.mode === 'available') {
            if (updateLabel) updateLabel.textContent = 'Download';
            tooltip = 'New version available';
            updateButton.removeAttribute('aria-disabled');
        } else if (payload.mode === 'downloading') {
            const percent = Math.round(payload.percent || 0);
            if (updateLabel) updateLabel.textContent = 'Download';
            tooltip = percent > 0 ? `Downloading update ${percent}%` : 'Downloading update';
            updateButton.setAttribute('aria-disabled', 'true');
        } else {
            if (updateLabel) updateLabel.textContent = 'Update';
            updateButton.removeAttribute('aria-disabled');
        }

        updateButton.title = tooltip;
        updateButton.setAttribute('aria-label', tooltip);
        updateButton.classList.remove('d-none');
    });

    const field = (id: string) => document.getElementById(id) as HTMLInputElement;
    const source = field('fileFrom');
    const destination = field('fileTo');
    const input = document.getElementById('inputType') as HTMLSelectElement;
    const output = document.getElementById('outputType') as HTMLSelectElement;
    const start = field('startConvert');
    const list = field('variables');
    const cases = field('variablesCases');
    const expression = document.getElementById('select_cases') as HTMLTextAreaElement;
    for (const type of Object.keys(formats) as Format[]) {
        const label = formats[type].label;
        input.add(new Option(label, type));
        if (outputExtensions(type).length) output.add(new Option(label, type));
    }
    const outputChoices = Array.from(output.options);
    const checks = () => Array.from(list.querySelectorAll<HTMLInputElement>('input[type=checkbox]'));
    let activeRow: HTMLElement | undefined;
    let busy = false;
    let sourceRevision: SourcePreview['revision'] | undefined;
    let savedChecks: boolean[] | undefined;

    function refresh() {
        field('selectFileFrom').disabled = busy || input.value === 'none';
        field('selectFileTo').disabled = busy || output.value === 'none';
        start.disabled = busy || !list.childElementCount || !destination.value || output.value === 'none';
        start.classList.toggle('btn-secondary', start.disabled);
        start.classList.toggle('btn-success', !start.disabled);
        field('fromTooltip').title = input.value === 'none' ? 'Select input type' : '';
        field('toTooltip').title = output.value === 'none' ? 'Select output type' : '';
        field('startConvertTooltip').title = start.disabled ? 'Complete information before conversion' : '';
    }

    async function run(label: string, action: () => Promise<void>) {
        if (busy) return;
        busy = true;
        field('loader').textContent = label;
        field('loader').classList.remove('d-none');
        field('cover').classList.remove('d-none');
        document.body.inert = true;
        refresh();
        try {
            await action();
        } catch (error) {
            await ipcRenderer.invoke('showError', error instanceof Error ? error.message : String(error));
        } finally {
            document.body.inert = false;
            field('loader').classList.add('d-none');
            field('cover').classList.add('d-none');
            busy = false;
            refresh();
        }
    }

    function clearVariables() {
        list.replaceChildren();
        cases.replaceChildren();
        field('variable-label').replaceChildren();
        field('value-labels').replaceChildren();
        activeRow = undefined;
    }

    const decode = (s: string) => s.replace(/<U\+([0-9a-f]{4})>/gi,
        (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));

    function displayVariables(variables: Variable[]) {
        for (const [index, variable] of variables.entries()) {
            const row = document.createElement('div');
            row.className = 'form-check ms-1';
            const check = document.createElement('input');
            check.type = 'checkbox';
            check.className = 'form-check-input';
            check.value = variable.name;
            check.checked = savedChecks?.[index] ?? true;
            check.setAttribute('aria-label', variable.name);
            row.append(check, document.createTextNode(variable.name));
            row.addEventListener('click', () => {
                const selected = row !== activeRow;
                activeRow?.classList.remove('activeVariable');
                activeRow = selected ? row : undefined;
                activeRow?.classList.add('activeVariable');
                field('variable-label').textContent = selected ? decode(variable.label || '') : '';
                const values = field('value-labels');
                values.replaceChildren();
                if (selected) {
                    for (const [value, label] of Object.entries(variable.values)) {
                        const line = document.createElement('div');
                        line.className = 'ms-2';
                        line.textContent = value + ' : ' + decode(label);
                        values.append(line);
                    }
                }
            });
            list.append(row);
            const item = document.createElement('div');
            item.className = 'caseVar ps-2';
            item.textContent = variable.name;
            item.addEventListener('dblclick', () => {
                const escaped = variable.name.replace(/([\\`])/g, '\\$1');
                expression.setRangeText('`' + escaped + '` ', expression.selectionStart, expression.selectionEnd, 'end');
                expression.focus();
            });
            cases.append(item);
        }
        filterLists();
    }

    function filterLists() {
        for (const item of checks()) item.parentElement!.hidden = !item.value.includes(field('varsearch').value);
        for (const item of Array.from(cases.children) as HTMLElement[]) {
            item.hidden = !item.textContent?.includes(field('varSearchCases').value);
        }
    }
    field('varsearch').addEventListener('input', filterLists);
    field('varSearchCases').addEventListener('input', filterLists);
    for (const [id, selected] of [['select-all-variables', true], ['deselect-all-variables', false]] as const) {
        field(id).addEventListener('click', () => checks().forEach(item => { item.checked = selected; }));
    }
    for (const [id, keep] of [['keep-variables', true], ['drop-variables', false]] as const) {
        field(id).addEventListener('click', () => {
            const query = field('filterInput').value;
            const pattern = field('filter2').checked;
            if (!query || (pattern && !query.startsWith('*') && !query.endsWith('*'))) {
                void ipcRenderer.invoke('showError', 'Enter text or a pattern starting or ending with *.');
                return;
            }
            for (const item of checks()) {
                const match = !pattern ? item.value.includes(query)
                    : query.startsWith('*') && query.endsWith('*') ? item.value.includes(query.slice(1, -1))
                    : query.startsWith('*') ? item.value.endsWith(query.slice(1)) : item.value.startsWith(query.slice(0, -1));
                if (match) item.checked = keep;
            }
        });
    }

    function suggestDestination() {
        const current = destination.value || source.value;
        const format = formats[output.value as Format];
        destination.value = current && format
            ? path.join(path.dirname(current), path.parse(current).name + '.' + format.extensions[0]) : '';
        refresh();
    }
    input.addEventListener('change', () => {
        source.value = '';
        destination.value = '';
        clearVariables();
        const previous = output.value;
        output.replaceChildren(...outputChoices.filter(option => option.value !== input.value || option.value === 'none'));
        output.value = previous !== input.value && previous ? previous : 'none';
        refresh();
    });
    output.addEventListener('change', suggestDestination);

    function readOptions(): ConversionOptions {
        const options: ConversionOptions = {};
        const encoding = field('fileEncoding').value;
        if (encoding !== 'utf8') options.encoding = encoding === 'default' ? null : encoding;
        if (field('recodeFALSE').checked) options.recode = false;
        return options;
    }

    async function preview(preserveSelection: boolean) {
        if (preserveSelection) {
            const current = checks();
            if (current.length) savedChecks = current.map(item => item.checked);
        } else {
            savedChecks = undefined;
            sourceRevision = undefined;
        }
        clearVariables();
        const next: SourcePreview = await ipcRenderer.invoke('previewFile', source.value, readOptions());
        if ((sourceRevision && sourceRevision.signature !== next.revision.signature) ||
            (savedChecks && savedChecks.length !== next.variables.length)) {
            throw new Error('The source changed. Reopen it and review the variables before converting.');
        }
        sourceRevision = next.revision;
        displayVariables(next.variables);
    }
    field('selectFileFrom').addEventListener('click', () => run('Reading...', async () => {
        const file: string = await ipcRenderer.invoke('chooseSource', input.value);
        if (!file) return;
        clearVariables();
        source.value = file;
        destination.value = '';
        suggestDestination();
        if (!formats[input.value as Format].extensions.includes(path.extname(file).slice(1).toLowerCase())) {
            throw new Error('Unsupported input type.');
        }
        await preview(false);
    }));
    for (const id of ['fileEncoding', 'recodeTRUE', 'recodeFALSE']) {
        field(id).addEventListener('change', () => { if (source.value) void run('Reading...', () => preview(true)); });
    }
    field('selectFileTo').addEventListener('click', () => run('Selecting...', async () => {
        const chosen = await ipcRenderer.invoke('chooseDestination', output.value, destination.value);
        if (chosen) destination.value = chosen;
    }));

    start.addEventListener('click', () => run('Converting...', async () => {
        const all = checks();
        const selected = all.flatMap((item, index) => item.checked ? [index + 1] : []);
        if (!selected.length) throw new Error('At least one variable has to be selected.');
        const options = readOptions();
        const subset = [];
        if (expression.value.trim()) subset.push(expression.value.trim());
        if (selected.length !== all.length) {
            subset.push('select = c(' + selected.join(', ') + ')');
        }
        if (subset.length) options.subset = subset.join(', ');
        if (field('harmonizeFALSE').checked) options.harmonize = false;
        if (field('chartonumTRUE').checked) options.chartonum = true;
        if (field('targetOS').value !== 'local') options.OS = field('targetOS').value;
        if (field('embedFALSE').checked) options.embed = false;
        if (output.value === 'stata' || output.value === 'xpt') {
            options.version = Number(field(output.value === 'stata' ? 'stataVersion' : 'xptVersion').value);
        }
        for (const key of ['agency', 'xmlang', 'IDNo', 'URI'] as const) {
            if (field(key).value) options[key] = field(key).value;
        }
        if (!field('monolang').checked) options.monolang = false;
        const saved = await ipcRenderer.invoke('convertFile', source.value, destination.value, options, sourceRevision);
        if (saved?.sourceChanged) {
            clearVariables();
            throw new Error(saved.sourceChanged);
        }
        if (saved && !field('keepSelectionCases').checked) expression.value = '';
    }));
    refresh();
});
