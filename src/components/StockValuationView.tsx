import React, { useEffect, useMemo, useState } from 'react';
import {
  Calculator,
  FileSpreadsheet,
  FileText,
  GripVertical,
  Plus,
  Save,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  calculateStockValuationLineValue,
  formatCurrencyBRL,
  formatDateBR,
  getTodayIsoDate,
  INVENTORY_CATEGORIES,
  STOCK_VALUATION_UNITS,
  validateInventoryCategoryPayload,
  validateStockValuationItemPayload,
  VALIDATION_LIMITS,
  type InventoryCategory,
  type StockValuation,
  type StockValuationItem,
  type StockValuationUnit,
} from '../types/domain';
import {
  exportStockValuationExcel,
  exportStockValuationPdf,
} from '../lib/exportUtils';
import { getFirestoreErrorMessage } from '../lib/firebase';
import type { ConfirmDialogState } from './ConfirmActionModal';

interface StockValuationViewProps {
  valuation: StockValuation | null;
  items: StockValuationItem[];
  categories: string[];
  loading: boolean;
  onCreateCategory: (name: string) => Promise<void>;
  onSaveHeader: (input: {
    title: string;
    referenceDate: string;
    notes: string;
  }) => Promise<void>;
  onSeedCatalog: (referenceDate: string) => Promise<void>;
  onSaveBatch: (
    updates: Array<{
      existing: StockValuationItem;
      name: string;
      category: InventoryCategory;
      unit: StockValuationUnit;
      unitCost: number;
      stockQty: number;
      sortOrder: number;
    }>,
    newGrandTotal: number
  ) => Promise<void>;
  onCreateItem: (input: {
    name: string;
    category: InventoryCategory;
    unit: StockValuationUnit;
    unitCost: number;
    stockQty: number;
    sortOrder: number;
  }) => Promise<void>;
  onDeleteItem: (item: StockValuationItem) => Promise<void>;
  requestConfirmation: (dialog: Omit<ConfirmDialogState, 'open'>) => void;
}

interface DraftRow {
  name: string;
  category: InventoryCategory;
  unit: StockValuationUnit;
  unitCost: string;
  stockQty: string;
}

type ValuationStatusFilter = 'all' | 'valued' | 'qty_no_price' | 'zero';

function parseNonNegNumber(raw: string): number {
  const normalized = raw.replace(',', '.').trim();
  if (!normalized) return 0;
  const n = Number(normalized);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
}

function fmtQty(n: number): string {
  return new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 3 }).format(n);
}

export const StockValuationView: React.FC<StockValuationViewProps> = ({
  valuation,
  items,
  categories,
  loading,
  onCreateCategory,
  onSaveHeader,
  onSeedCatalog,
  onSaveBatch,
  onCreateItem,
  onDeleteItem,
  requestConfirmation,
}) => {
  const [titleInput, setTitleInput] = useState('Compra de Estoque — Creps Urca');
  const [referenceDateInput, setReferenceDateInput] = useState(getTodayIsoDate());
  const [notesInput, setNotesInput] = useState('');

  const [categoryFilter, setCategoryFilter] = useState<'all' | InventoryCategory>('all');
  const [statusFilter, setStatusFilter] = useState<ValuationStatusFilter>('all');
  const [searchTerm, setSearchTerm] = useState('');

  const [drafts, setDrafts] = useState<Record<string, DraftRow>>({});
  const [orderDraftIds, setOrderDraftIds] = useState<string[] | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionBanner, setActionBanner] = useState<string | null>(null);

  // Add new item modal
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newCategory, setNewCategory] = useState<InventoryCategory>(
    categories[0] || INVENTORY_CATEGORIES[0]
  );
  const [newUnit, setNewUnit] = useState<StockValuationUnit>('kg');
  const [newUnitCost, setNewUnitCost] = useState('0');
  const [newStockQty, setNewStockQty] = useState('0');

  // Create Category modal state
  const [newCatModalOpen, setNewCatModalOpen] = useState(false);
  const [newCatName, setNewCatName] = useState('');
  const [newCatBusy, setNewCatBusy] = useState(false);
  const [newCatError, setNewCatError] = useState<string | null>(null);
  const [newCatAssignToNewItem, setNewCatAssignToNewItem] = useState(false);

  // Export modal (PDF or Excel)
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exportFormat, setExportFormat] = useState<'pdf' | 'excel'>('pdf');
  const [exportMode, setExportMode] = useState<'all' | 'selected'>('all');
  const [exportSelectedCategories, setExportSelectedCategories] = useState<
    InventoryCategory[]
  >(categories.length > 0 ? categories : [...INVENTORY_CATEGORIES]);

  // Sync header inputs when valuation document loads or updates
  useEffect(() => {
    if (!valuation) return;
    setTitleInput(valuation.title || 'Compra de Estoque — Creps Urca');
    setReferenceDateInput(valuation.referenceDate || getTodayIsoDate());
    setNotesInput(valuation.notes || '');
  }, [valuation?.title, valuation?.referenceDate, valuation?.notes]);

  const sortedItems = useMemo(() => {
    return [...items].sort((a, b) => {
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      return a.name.localeCompare(b.name, 'pt-BR');
    });
  }, [items]);

  const allCategories = useMemo(() => {
    const seen = new Set<string>();
    const merged: string[] = [];
    const pushUnique = (raw: string) => {
      const clean = raw.trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      merged.push(clean);
    };
    categories.forEach(pushUnique);
    sortedItems.forEach((i) => pushUnique(i.category));
    return merged.length > 0 ? merged : [...INVENTORY_CATEGORIES];
  }, [categories, sortedItems]);

  const orderedItems = useMemo(() => {
    if (!orderDraftIds) return sortedItems;
    const byId = new Map(sortedItems.map((i) => [i.id, i]));
    const seen = new Set<string>();
    const arranged: StockValuationItem[] = [];
    for (const id of orderDraftIds) {
      const found = byId.get(id);
      if (found && !seen.has(id)) {
        arranged.push(found);
        seen.add(id);
      }
    }
    for (const item of sortedItems) {
      if (!seen.has(item.id)) {
        arranged.push(item);
      }
    }
    return arranged;
  }, [sortedItems, orderDraftIds]);

  // Prune stale drafts once Firestore commits matching values
  useEffect(() => {
    setDrafts((prev) => {
      const next: Record<string, DraftRow> = {};
      const byId = new Map(sortedItems.map((i) => [i.id, i]));
      for (const [id, draft] of Object.entries(prev)) {
        const item = byId.get(id);
        if (!item) continue;
        const cost = parseNonNegNumber(draft.unitCost);
        const qty = parseNonNegNumber(draft.stockQty);
        const same =
          draft.name.trim() === item.name &&
          draft.category.trim() === item.category &&
          draft.unit === item.unit &&
          !Number.isNaN(cost) &&
          !Number.isNaN(qty) &&
          Math.round(cost * 100) / 100 === Math.round(item.unitCost * 100) / 100 &&
          Math.round(qty * 1000) / 1000 === Math.round(item.stockQty * 1000) / 1000;
        if (!same) {
          next[id] = draft;
        }
      }
      return next;
    });
  }, [sortedItems]);

  // Clear orderDraftIds once Firestore reflects the saved sortOrder
  useEffect(() => {
    if (!orderDraftIds) return;
    const allCommitted = orderedItems.every((item, idx) => item.sortOrder === idx + 1);
    if (allCommitted) {
      setOrderDraftIds(null);
    }
  }, [orderedItems, orderDraftIds]);

  const getRowValues = (item: StockValuationItem) => {
    const draft = drafts[item.id];
    const name = draft ? draft.name : item.name;
    const category = draft ? draft.category : item.category;
    const unit: StockValuationUnit = draft ? draft.unit : item.unit;
    const unitCostStr = draft ? draft.unitCost : String(item.unitCost);
    const stockQtyStr = draft ? draft.stockQty : String(item.stockQty);
    const unitCostNum = parseNonNegNumber(unitCostStr);
    const stockQtyNum = parseNonNegNumber(stockQtyStr);
    const lineValue =
      !Number.isNaN(unitCostNum) && !Number.isNaN(stockQtyNum)
        ? calculateStockValuationLineValue(unit, unitCostNum, stockQtyNum)
        : 0;

    return {
      name,
      category,
      unit,
      unitCostStr,
      stockQtyStr,
      unitCostNum,
      stockQtyNum,
      lineValue,
    };
  };

  const dirtyUpdates = useMemo(() => {
    const list: Array<{
      existing: StockValuationItem;
      name: string;
      category: InventoryCategory;
      unit: StockValuationUnit;
      unitCost: number;
      stockQty: number;
      sortOrder: number;
    }> = [];

    orderedItems.forEach((item, index) => {
      const nextSortOrder = index + 1;
      const draft = drafts[item.id];
      const orderChanged = orderDraftIds !== null && nextSortOrder !== item.sortOrder;
      if (!draft && !orderChanged) return;

      const cleanName = (draft ? draft.name : item.name).trim();
      const cleanCategory = (draft ? draft.category : item.category).trim();
      const unit = draft ? draft.unit : item.unit;
      const unitCost = draft ? parseNonNegNumber(draft.unitCost) : item.unitCost;
      const stockQty = draft ? parseNonNegNumber(draft.stockQty) : item.stockQty;
      const roundedCost = Number.isNaN(unitCost) ? NaN : Math.round(unitCost * 100) / 100;
      const roundedQty = Number.isNaN(stockQty) ? NaN : Math.round(stockQty * 1000) / 1000;

      if (
        !cleanName ||
        !cleanCategory ||
        Number.isNaN(roundedCost) ||
        Number.isNaN(roundedQty) ||
        cleanName !== item.name ||
        cleanCategory !== item.category ||
        unit !== item.unit ||
        roundedCost !== Math.round(item.unitCost * 100) / 100 ||
        roundedQty !== Math.round(item.stockQty * 1000) / 1000 ||
        orderChanged
      ) {
        list.push({
          existing: item,
          name: cleanName,
          category: cleanCategory,
          unit,
          unitCost: roundedCost,
          stockQty: roundedQty,
          sortOrder: nextSortOrder,
        });
      }
    });
    return list;
  }, [orderedItems, drafts, orderDraftIds]);

  const effectiveItems = useMemo(() => {
    return orderedItems.map((item, idx) => {
      const row = getRowValues(item);
      return {
        ...item,
        name: row.name.trim() || item.name,
        category: row.category.trim() || item.category,
        unit: row.unit,
        unitCost: Number.isNaN(row.unitCostNum) ? item.unitCost : row.unitCostNum,
        stockQty: Number.isNaN(row.stockQtyNum) ? item.stockQty : row.stockQtyNum,
        sortOrder: idx + 1,
      };
    });
  }, [orderedItems, drafts]);

  const draftGrandTotal = useMemo(() => {
    const raw = effectiveItems.reduce(
      (sum, item) =>
        sum + calculateStockValuationLineValue(item.unit, item.unitCost, item.stockQty),
      0
    );
    return Math.round(raw * 100) / 100;
  }, [effectiveItems]);

  const pricedItemsCount = useMemo(() => {
    return effectiveItems.filter(
      (item) => calculateStockValuationLineValue(item.unit, item.unitCost, item.stockQty) > 0
    ).length;
  }, [effectiveItems]);

  const filteredItems = useMemo(() => {
    return orderedItems.filter((item) => {
      const row = getRowValues(item);
      if (categoryFilter !== 'all' && row.category !== categoryFilter) return false;
      if (statusFilter === 'valued' && row.lineValue <= 0) return false;
      if (
        statusFilter === 'qty_no_price' &&
        !(row.stockQtyNum > 0 && row.unitCostNum === 0)
      ) {
        return false;
      }
      if (
        statusFilter === 'zero' &&
        (row.lineValue > 0 || row.stockQtyNum > 0 || row.unitCostNum > 0)
      ) {
        return false;
      }
      if (searchTerm.trim()) {
        const q = searchTerm.toLowerCase();
        return (
          row.name.toLowerCase().includes(q) ||
          row.category.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [orderedItems, categoryFilter, statusFilter, searchTerm, drafts]);

  const filteredTotal = useMemo(() => {
    const raw = filteredItems.reduce((sum, item) => sum + getRowValues(item).lineValue, 0);
    return Math.round(raw * 100) / 100;
  }, [filteredItems, drafts]);

  const headerDirty = Boolean(
    titleInput.trim() !== (valuation?.title || 'Compra de Estoque — Creps Urca') ||
      (referenceDateInput || '') !== (valuation?.referenceDate || getTodayIsoDate()) ||
      notesInput.trim() !== (valuation?.notes || '')
  );

  const updateDraft = (item: StockValuationItem, patch: Partial<DraftRow>) => {
    setDrafts((prev) => {
      const current = prev[item.id] || {
        name: item.name,
        category: item.category,
        unit: item.unit,
        unitCost: String(item.unitCost),
        stockQty: String(item.stockQty),
      };
      return {
        ...prev,
        [item.id]: { ...current, ...patch },
      };
    });
  };

  const reorderByIds = (sourceId: string, targetId: string) => {
    if (sourceId === targetId) return;
    const ids = orderedItems.map((i) => i.id);
    const fromIdx = ids.indexOf(sourceId);
    const toIdx = ids.indexOf(targetId);
    if (fromIdx === -1 || toIdx === -1) return;
    const next = [...ids];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    setOrderDraftIds(next);
  };

  const moveItemInFiltered = (itemId: string, direction: -1 | 1) => {
    const idx = filteredItems.findIndex((i) => i.id === itemId);
    const targetIdx = idx + direction;
    if (idx === -1 || targetIdx < 0 || targetIdx >= filteredItems.length) return;
    reorderByIds(itemId, filteredItems[targetIdx].id);
  };

  const handleSaveHeader = () => {
    const cleanTitle = titleInput.trim();
    if (
      cleanTitle.length < VALIDATION_LIMITS.VALUATION_TITLE_MIN ||
      cleanTitle.length > VALIDATION_LIMITS.VALUATION_TITLE_MAX
    ) {
      setFormError(
        `O título deve ter entre ${VALIDATION_LIMITS.VALUATION_TITLE_MIN} e ${VALIDATION_LIMITS.VALUATION_TITLE_MAX} caracteres.`
      );
      return;
    }
    if (referenceDateInput && !VALIDATION_LIMITS.ISO_DATE_REGEX.test(referenceDateInput)) {
      setFormError('Informe uma data de contagem válida.');
      return;
    }
    setFormError(null);

    requestConfirmation({
      title: 'Confirmar Dados do Levantamento',
      description:
        'Deseja salvar o título, a data da contagem e as observações deste levantamento de compra de estoque?',
      details: [
        { label: 'Título', value: cleanTitle },
        {
          label: 'Data da Contagem',
          value: referenceDateInput ? formatDateBR(referenceDateInput) : 'Não informada',
        },
        { label: 'Total Atual', value: formatCurrencyBRL(draftGrandTotal) },
      ],
      confirmLabel: 'Salvar Cabeçalho',
      tone: 'primary',
      onConfirm: async () => {
        await onSaveHeader({
          title: cleanTitle,
          referenceDate: referenceDateInput,
          notes: notesInput.trim(),
        });
        setActionBanner('Dados do levantamento atualizados com sucesso.');
      },
    });
  };

  const handleSeedCatalog = () => {
    requestConfirmation({
      title: 'Carregar 114 Ingredientes do Restaurante',
      description:
        'Todos os 114 ingredientes e embalagens cadastrados no restaurante serão carregados nas 10 categorias com unidades padronizadas (kg, gr ou un) para precificação da compra.',
      details: [
        { label: 'Quantidade de itens', value: '114 ingredientes e insumos' },
        {
          label: 'Data da Contagem',
          value: referenceDateInput ? formatDateBR(referenceDateInput) : formatDateBR(getTodayIsoDate()),
        },
      ],
      confirmLabel: 'Carregar 114 Ingredientes',
      tone: 'primary',
      onConfirm: async () => {
        await onSeedCatalog(referenceDateInput || getTodayIsoDate());
        setActionBanner(
          '114 ingredientes carregados com sucesso! Informe o Preço de Custo e a Qtd. em Estoque para calcular o valor total.'
        );
      },
    });
  };

  const handleSaveBatch = () => {
    if (dirtyUpdates.length === 0) return;

    const invalid = dirtyUpdates.find(
      (u) =>
        Number.isNaN(u.unitCost) ||
        Number.isNaN(u.stockQty) ||
        Boolean(
          validateStockValuationItemPayload({
            name: u.name,
            category: u.category,
            unit: u.unit,
            unitCost: u.unitCost,
            stockQty: u.stockQty,
          })
        )
    );

    if (invalid) {
      setFormError(
        `Verifique o nome, a categoria, Preço de Custo e Qtd. em Estoque em "${invalid.name || invalid.existing.name}". O nome é obrigatório e os valores devem ser maiores ou iguais a zero.`
      );
      return;
    }

    setFormError(null);

    requestConfirmation({
      title: 'Salvar Alterações da Compra de Estoque',
      description: `Deseja gravar as alterações de ${dirtyUpdates.length} item(ns)?`,
      details: [
        { label: 'Itens alterados', value: `${dirtyUpdates.length} registro(s)` },
        { label: 'Total Consolidado da Compra', value: formatCurrencyBRL(draftGrandTotal) },
      ],
      confirmLabel: 'Salvar Alterações',
      tone: 'primary',
      onConfirm: async () => {
        await onSaveBatch(dirtyUpdates, draftGrandTotal);
        setOrderDraftIds(null);
        setActionBanner(
          `Alterações salvas! Valor total atualizado da compra: ${formatCurrencyBRL(draftGrandTotal)}.`
        );
      },
    });
  };

  const handleCreateItemSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const unitCost = parseNonNegNumber(newUnitCost);
    const stockQty = parseNonNegNumber(newStockQty);
    const maxSortOrder = orderedItems.reduce(
      (max, item) => Math.max(max, item.sortOrder),
      orderedItems.length
    );
    const payload = {
      name: newName,
      category: newCategory,
      unit: newUnit,
      unitCost: Number.isNaN(unitCost) ? -1 : Math.round(unitCost * 100) / 100,
      stockQty: Number.isNaN(stockQty) ? -1 : Math.round(stockQty * 1000) / 1000,
      sortOrder: maxSortOrder + 1,
    };

    const err = validateStockValuationItemPayload(payload);
    if (err) {
      setFormError(err);
      return;
    }
    setFormError(null);

    const previewTotal = calculateStockValuationLineValue(
      payload.unit,
      payload.unitCost,
      payload.stockQty
    );

    requestConfirmation({
      title: 'Confirmar Novo Item na Compra de Estoque',
      description: 'Deseja incluir este ingrediente/insumo na planilha de compra de estoque?',
      details: [
        { label: 'Ingrediente / Item', value: newName.trim() },
        { label: 'Categoria', value: newCategory },
        {
          label: 'Preço de Custo',
          value: `${formatCurrencyBRL(payload.unitCost)} ${payload.unit === 'un' ? '/un' : '/kg'}`,
        },
        {
          label: 'Qtd. em Estoque',
          value: `${fmtQty(payload.stockQty)} ${payload.unit}`,
        },
        { label: 'Valor Calculado', value: formatCurrencyBRL(previewTotal) },
      ],
      confirmLabel: 'Incluir Item',
      tone: 'primary',
      onConfirm: async () => {
        await onCreateItem(payload);
        setCreateOpen(false);
        setNewName('');
        setNewUnit('kg');
        setNewUnitCost('0');
        setNewStockQty('0');
        setActionBanner(`Item "${newName.trim()}" incluído na Compra de Estoque.`);
      },
    });
  };

  const handleDeleteRow = (item: StockValuationItem) => {
    const row = getRowValues(item);
    requestConfirmation({
      title: 'Confirmar Exclusão de Item',
      description: `Deseja remover "${item.name}" (${item.category}) do levantamento de compra de estoque?`,
      details: [
        { label: 'Item', value: item.name },
        {
          label: 'Qtd. em Estoque',
          value: `${fmtQty(row.stockQtyNum || 0)} ${row.unit}`,
        },
        { label: 'Valor Calculado', value: formatCurrencyBRL(row.lineValue) },
      ],
      confirmLabel: 'Excluir Item',
      tone: 'danger',
      onConfirm: async () => {
        await onDeleteItem(item);
      },
    });
  };

  const openNewCategoryDialog = (assignToNewItem = false) => {
    setNewCatName('');
    setNewCatError(null);
    setNewCatAssignToNewItem(assignToNewItem);
    setNewCatModalOpen(true);
  };

  const handleCreateCategorySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newCatName.trim();
    const err = validateInventoryCategoryPayload(clean);
    if (err) {
      setNewCatError(err);
      return;
    }
    if (allCategories.some((c) => c.trim().toLowerCase() === clean.toLowerCase())) {
      setNewCatError(`A categoria "${clean}" já existe.`);
      return;
    }
    setNewCatError(null);
    setNewCatBusy(true);
    try {
      await onCreateCategory(clean);
      if (newCatAssignToNewItem) {
        setNewCategory(clean);
      }
      setNewCatModalOpen(false);
      setNewCatName('');
      setActionBanner(
        `Categoria "${clean}" criada e disponível no Inventário e na Compra de Estoque.`
      );
    } catch (error: unknown) {
      setNewCatError(getFirestoreErrorMessage(error));
    } finally {
      setNewCatBusy(false);
    }
  };

  const openExportDialog = (format: 'pdf' | 'excel') => {
    setExportFormat(format);
    if (categoryFilter === 'all') {
      setExportMode('all');
      setExportSelectedCategories([...allCategories]);
    } else {
      setExportMode('selected');
      setExportSelectedCategories([categoryFilter]);
    }
    setExportModalOpen(true);
  };

  const toggleExportCategory = (cat: InventoryCategory) => {
    setExportSelectedCategories((prev) =>
      prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat]
    );
  };

  const handleConfirmExport = () => {
    const chosenCats =
      exportMode === 'all' ? [...allCategories] : exportSelectedCategories;
    if (chosenCats.length === 0) return;

    const exportItems = effectiveItems.filter((item) => chosenCats.includes(item.category));
    const selectedCategoriesLabel =
      exportMode === 'all' || chosenCats.length === allCategories.length
        ? `Todas as categorias (${allCategories.length})`
        : chosenCats.join(', ');

    const effectiveValuation: StockValuation = {
      id: valuation?.id || 'creps-urca',
      workspaceId: 'creps-urca',
      title: titleInput.trim() || 'Compra de Estoque — Creps Urca',
      referenceDate: referenceDateInput || getTodayIsoDate(),
      notes: notesInput.trim(),
      createdByUid: valuation?.createdByUid || '',
    };

    if (exportFormat === 'pdf') {
      exportStockValuationPdf({
        items: exportItems,
        valuation: effectiveValuation,
        selectedCategoriesLabel,
      });
    } else {
      exportStockValuationExcel({
        items: exportItems,
        valuation: effectiveValuation,
        selectedCategoriesLabel,
      });
    }
    setExportModalOpen(false);
  };

  const modalPreviewValue = useMemo(() => {
    const c = parseNonNegNumber(newUnitCost);
    const q = parseNonNegNumber(newStockQty);
    if (Number.isNaN(c) || Number.isNaN(q)) return 0;
    return calculateStockValuationLineValue(newUnit, c, q);
  }, [newUnit, newUnitCost, newStockQty]);

  return (
    <div className="space-y-6">
      {/* Header & Valuation Total Summary */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <Calculator className="w-4 h-4 text-teal-700 dark:text-teal-400 shrink-0" />
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                Compra de Estoque &amp; Precificação (Repasse ao Antigo Dono)
              </h2>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 max-w-2xl leading-relaxed">
              Calcule o valor financeiro do estoque físico existente para compra na transição. Quando a unidade for{' '}
              <strong className="font-mono text-slate-700 dark:text-slate-200">gr</strong>, o preço de custo é considerado por{' '}
              <strong className="text-slate-700 dark:text-slate-200">kg</strong> e a quantidade é dividida por{' '}
              <strong className="font-mono text-slate-700 dark:text-slate-200">1.000</strong> automaticamente (ex.:{' '}
              <span className="font-mono">3.600 gr × R$ 20,00/kg = R$ 72,00</span>).
            </p>
          </div>

          <div className="flex flex-col sm:items-end shrink-0">
            <span className="text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Valor Total da Compra
            </span>
            <span className="font-mono tabular-nums text-2xl font-bold text-teal-700 dark:text-teal-400">
              {formatCurrencyBRL(draftGrandTotal)}
            </span>
            <span className="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
              {pricedItemsCount} de {sortedItems.length} itens com valor apurado
            </span>
          </div>
        </div>

        {/* Action Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-slate-200 dark:border-slate-800">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => openExportDialog('pdf')}
              disabled={sortedItems.length === 0}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-800 dark:text-slate-100 transition-colors whitespace-nowrap disabled:opacity-50"
            >
              <FileText className="w-4 h-4 text-teal-700 dark:text-teal-400" />
              Exportar PDF
            </button>

            <button
              type="button"
              onClick={() => openExportDialog('excel')}
              disabled={sortedItems.length === 0}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-800 dark:text-slate-100 transition-colors whitespace-nowrap disabled:opacity-50"
            >
              <FileSpreadsheet className="w-4 h-4 text-emerald-700 dark:text-emerald-400" />
              Exportar Excel
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {sortedItems.length === 0 && !loading && (
              <button
                type="button"
                onClick={handleSeedCatalog}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 dark:bg-teal-600 dark:hover:bg-teal-700 text-white text-xs font-semibold transition-colors whitespace-nowrap"
              >
                <Sparkles className="w-4 h-4" />
                Carregar 114 Ingredientes do Restaurante
              </button>
            )}

            <button
              type="button"
              onClick={() => openNewCategoryDialog(false)}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-800 dark:text-slate-100 transition-colors whitespace-nowrap"
            >
              <Plus className="w-4 h-4 text-teal-700 dark:text-teal-400" />
              Nova Categoria
            </button>

            <button
              type="button"
              onClick={() => {
                setFormError(null);
                setCreateOpen(true);
              }}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-800 dark:text-slate-100 transition-colors whitespace-nowrap"
            >
              <Plus className="w-4 h-4" />
              Novo Item
            </button>

            {dirtyUpdates.length > 0 && (
              <button
                type="button"
                onClick={handleSaveBatch}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 dark:bg-teal-600 dark:hover:bg-teal-700 text-white text-xs font-semibold transition-colors whitespace-nowrap"
              >
                <Save className="w-4 h-4" />
                Salvar Alterações ({dirtyUpdates.length})
              </button>
            )}
          </div>
        </div>

        {/* Header Metadata Form */}
        <div className="pt-4 border-t border-slate-200 dark:border-slate-800 grid grid-cols-1 lg:grid-cols-12 gap-3.5 items-end">
          <div className="lg:col-span-4 space-y-1.5">
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
              Título do Levantamento
            </label>
            <input
              type="text"
              maxLength={VALIDATION_LIMITS.VALUATION_TITLE_MAX}
              value={titleInput}
              onChange={(e) => setTitleInput(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100 focus:border-teal-600 focus:outline-none"
            />
          </div>

          <div className="lg:col-span-3 space-y-1.5">
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
              Data da Contagem / Compra
            </label>
            <input
              type="date"
              value={referenceDateInput}
              onChange={(e) => setReferenceDateInput(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs font-mono text-slate-900 dark:text-slate-100 focus:border-teal-600 focus:outline-none"
            />
          </div>

          <div className="lg:col-span-3 space-y-1.5">
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
              Observações do Acordo (opcional)
            </label>
            <input
              type="text"
              maxLength={VALIDATION_LIMITS.VALUATION_NOTES_MAX}
              value={notesInput}
              onChange={(e) => setNotesInput(e.target.value)}
              placeholder="Ex.: Conferido na loja dia 30/11..."
              className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100 focus:border-teal-600 focus:outline-none"
            />
          </div>

          <div className="lg:col-span-2 flex justify-end">
            <button
              type="button"
              disabled={!headerDirty}
              onClick={handleSaveHeader}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-800 dark:text-slate-100 disabled:opacity-45 transition-colors whitespace-nowrap"
            >
              <Save className="w-3.5 h-3.5 text-teal-700 dark:text-teal-400" />
              Salvar Dados
            </button>
          </div>
        </div>
      </div>

      {actionBanner && (
        <div className="px-4 py-3 rounded-xl border border-teal-200 dark:border-teal-900 bg-teal-50/60 dark:bg-teal-950/30 flex items-center justify-between gap-3 text-xs text-teal-900 dark:text-teal-200">
          <span>{actionBanner}</span>
          <button
            type="button"
            onClick={() => setActionBanner(null)}
            className="text-teal-700 dark:text-teal-400 hover:opacity-75"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {formError && !createOpen && (
        <div className="p-3.5 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {formError}
        </div>
      )}

      {/* Loading Skeleton */}
      {loading && sortedItems.length === 0 && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-3">
          <div className="h-5 w-52 bg-slate-200 dark:bg-slate-800 rounded animate-pulse" />
          <div className="h-10 w-full bg-slate-100 dark:bg-slate-800/70 rounded animate-pulse" />
          <div className="h-10 w-full bg-slate-100 dark:bg-slate-800/70 rounded animate-pulse" />
          <div className="h-10 w-full bg-slate-100 dark:bg-slate-800/70 rounded animate-pulse" />
        </div>
      )}

      {/* Empty Onboarding State */}
      {!loading && sortedItems.length === 0 && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-10 text-center space-y-4">
          <Calculator className="w-8 h-8 text-teal-700 dark:text-teal-400 mx-auto" />
          <div className="space-y-1.5">
            <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
              Nenhum item na precificação de compra de estoque
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 max-w-xl mx-auto leading-relaxed">
              Esta aba é independente do Inventário Mensal e serve para calcular o valor exato da compra do estoque existente do antigo dono. Puxe os 114 ingredientes cadastrados com um clique para começar.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            <button
              type="button"
              onClick={handleSeedCatalog}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-teal-700 hover:bg-teal-800 dark:bg-teal-600 dark:hover:bg-teal-700 text-white text-xs font-semibold transition-colors"
            >
              <Sparkles className="w-4 h-4" />
              Carregar 114 Ingredientes do Restaurante
            </button>
            <button
              type="button"
              onClick={() => {
                setFormError(null);
                setCreateOpen(true);
              }}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-800 dark:text-slate-100 transition-colors"
            >
              <Plus className="w-4 h-4" />
              Adicionar Item Manualmente
            </button>
          </div>
        </div>
      )}

      {/* Populated Table & Filters */}
      {sortedItems.length > 0 && (
        <>
          {/* Category Filter Tabs */}
          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg">
            <button
              type="button"
              onClick={() => setCategoryFilter('all')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                categoryFilter === 'all'
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              Todas ({orderedItems.length})
            </button>
            {allCategories.map((cat) => {
              const count = orderedItems.filter((i) => getRowValues(i).category === cat).length;
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategoryFilter(cat)}
                  className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    categoryFilter === cat
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  {cat} ({count})
                </button>
              );
            })}
          </div>

          {/* Search & Status Filter */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Buscar ingrediente ou categoria..."
                className="w-full pl-10 pr-4 py-2.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-teal-600 focus:outline-none"
              />
            </div>

            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as ValuationStatusFilter)}
              aria-label="Filtrar itens por precificação"
              className="px-3.5 py-2.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100 focus:border-teal-600 focus:outline-none"
            >
              <option value="all">Todos os itens ({sortedItems.length})</option>
              <option value="valued">Com valor apurado (&gt; R$ 0,00)</option>
              <option value="qty_no_price">Com qtd. em estoque sem preço</option>
              <option value="zero">Zerados (R$ 0,00)</option>
            </select>
          </div>

          {/* Valuation Spreadsheet Table */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 text-xs font-medium text-slate-500 dark:text-slate-400">
                    <th className="py-3 px-2 w-9 text-center" title="Arraste para reordenar">
                      <span className="sr-only">Ordem</span>
                    </th>
                    <th className="py-3 px-4 min-w-[220px]">Ingrediente / Item</th>
                    <th className="py-3 px-4">Categoria</th>
                    <th className="py-3 px-4 w-24">Unid.</th>
                    <th className="py-3 px-4 text-right w-44">Preço de Custo</th>
                    <th className="py-3 px-4 text-right w-36">Qtd. em Estoque</th>
                    <th className="py-3 px-4 text-right w-36">Valor</th>
                    <th className="py-3 px-4 text-right w-14">Ação</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-sm">
                  {filteredItems.length === 0 ? (
                    <tr>
                      <td
                        colSpan={8}
                        className="py-8 px-4 text-center text-xs text-slate-500 dark:text-slate-400"
                      >
                        Nenhum ingrediente encontrado para o filtro aplicado.
                      </td>
                    </tr>
                  ) : (
                    filteredItems.map((item) => {
                      const row = getRowValues(item);
                      const orderIdx = orderedItems.findIndex((i) => i.id === item.id);
                      const isOrderChanged =
                        orderDraftIds !== null && orderIdx !== -1 && orderIdx + 1 !== item.sortOrder;
                      const isDirty = Boolean(drafts[item.id]) || isOrderChanged;
                      const isDragging = draggingId === item.id;
                      const isDragTarget = dragOverId === item.id && draggingId !== item.id;
                      const costUnitHint = row.unit === 'un' ? '/un' : '/kg';

                      return (
                        <tr
                          key={item.id}
                          onDragOver={(e) => {
                            if (!draggingId || draggingId === item.id) return;
                            e.preventDefault();
                            e.dataTransfer.dropEffect = 'move';
                            if (dragOverId !== item.id) setDragOverId(item.id);
                          }}
                          onDragLeave={() => {
                            if (dragOverId === item.id) setDragOverId(null);
                          }}
                          onDrop={(e) => {
                            e.preventDefault();
                            const sourceId = draggingId || e.dataTransfer.getData('text/plain');
                            if (sourceId && sourceId !== item.id) {
                              reorderByIds(sourceId, item.id);
                            }
                            setDraggingId(null);
                            setDragOverId(null);
                          }}
                          onDragEnd={() => {
                            setDraggingId(null);
                            setDragOverId(null);
                          }}
                          className={`transition-colors ${isDragging ? 'opacity-45' : ''} ${
                            isDragTarget
                              ? 'border-t-2 border-t-teal-600 bg-teal-50/70 dark:bg-teal-950/40'
                              : isDirty
                              ? 'bg-teal-50/40 dark:bg-teal-950/20'
                              : 'hover:bg-slate-50/70 dark:hover:bg-slate-800/40'
                          }`}
                        >
                          <td className="py-2.5 px-2 text-center">
                            <button
                              type="button"
                              draggable
                              onDragStart={(e) => {
                                setDraggingId(item.id);
                                e.dataTransfer.effectAllowed = 'move';
                                e.dataTransfer.setData('text/plain', item.id);
                                const rowEl = e.currentTarget.closest('tr');
                                if (rowEl && e.dataTransfer.setDragImage) {
                                  e.dataTransfer.setDragImage(rowEl, 24, 20);
                                }
                              }}
                              onDragEnd={() => {
                                setDraggingId(null);
                                setDragOverId(null);
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'ArrowUp') {
                                  e.preventDefault();
                                  moveItemInFiltered(item.id, -1);
                                } else if (e.key === 'ArrowDown') {
                                  e.preventDefault();
                                  moveItemInFiltered(item.id, 1);
                                }
                              }}
                              title="Arraste para reordenar ou use as setas ↑ / ↓"
                              aria-label={`Reordenar ${row.name || item.name}`}
                              className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-grab active:cursor-grabbing"
                            >
                              <GripVertical className="w-4 h-4" />
                            </button>
                          </td>

                          <td className="py-2.5 px-4 font-medium text-slate-900 dark:text-slate-100">
                            <div className="flex items-center gap-2">
                              <input
                                type="text"
                                maxLength={VALIDATION_LIMITS.INVENTORY_NAME_MAX}
                                value={row.name}
                                onChange={(e) => updateDraft(item, { name: e.target.value })}
                                aria-label={`Nome do item ${item.name}`}
                                className="w-full min-w-[180px] px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs font-medium text-slate-900 dark:text-slate-100 focus:border-teal-600 focus:outline-none"
                              />
                              {item.hasPendingWrites && (
                                <span className="text-[11px] text-amber-600 dark:text-amber-400 shrink-0">
                                  · Pendente
                                </span>
                              )}
                            </div>
                          </td>

                          <td className="py-2.5 px-4 text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
                            <select
                              value={row.category}
                              onChange={(e) => updateDraft(item, { category: e.target.value })}
                              aria-label={`Categoria de ${row.name || item.name}`}
                              className="max-w-[200px] px-2 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-slate-800 dark:text-slate-100 focus:border-teal-600 focus:outline-none"
                            >
                              {!allCategories.includes(row.category) && (
                                <option value={row.category}>{row.category}</option>
                              )}
                              {allCategories.map((cat) => (
                                <option key={cat} value={cat}>
                                  {cat}
                                </option>
                              ))}
                            </select>
                          </td>

                          <td className="py-2.5 px-4">
                            <select
                              value={row.unit}
                              onChange={(e) =>
                                updateDraft(item, {
                                  unit: e.target.value as StockValuationUnit,
                                })
                              }
                              aria-label={`Unidade de ${row.name || item.name}`}
                              className="w-20 px-2 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs font-mono text-slate-800 dark:text-slate-100 focus:border-teal-600 focus:outline-none"
                            >
                              {STOCK_VALUATION_UNITS.map((u) => (
                                <option key={u} value={u}>
                                  {u}
                                </option>
                              ))}
                            </select>
                          </td>

                          <td className="py-2.5 px-4 text-right">
                            <div className="inline-flex items-center justify-end gap-1">
                              <span className="text-[11px] font-mono text-slate-400">R$</span>
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                value={row.unitCostStr}
                                onChange={(e) =>
                                  updateDraft(item, { unitCost: e.target.value })
                                }
                                aria-label={`Preço de custo de ${row.name || item.name}`}
                                className="w-24 px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-right font-mono tabular-nums text-xs text-slate-900 dark:text-slate-100 focus:border-teal-600 focus:outline-none"
                              />
                              <span className="text-[11px] font-mono text-slate-400 w-6 text-left">
                                {costUnitHint}
                              </span>
                            </div>
                          </td>

                          <td className="py-2.5 px-4 text-right">
                            <input
                              type="number"
                              step="0.001"
                              min="0"
                              value={row.stockQtyStr}
                              onChange={(e) =>
                                updateDraft(item, { stockQty: e.target.value })
                              }
                              aria-label={`Quantidade em estoque de ${row.name || item.name}`}
                              className="w-28 px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-right font-mono tabular-nums text-xs text-slate-900 dark:text-slate-100 focus:border-teal-600 focus:outline-none"
                            />
                          </td>

                          <td className="py-2.5 px-4 text-right font-mono tabular-nums text-xs font-semibold whitespace-nowrap">
                            <span
                              className={
                                row.lineValue > 0
                                  ? 'text-teal-700 dark:text-teal-400'
                                  : 'text-slate-400 dark:text-slate-500'
                              }
                            >
                              {formatCurrencyBRL(row.lineValue)}
                            </span>
                          </td>

                          <td className="py-2.5 px-4 text-right">
                            <button
                              type="button"
                              onClick={() => handleDeleteRow(item)}
                              aria-label={`Remover ${row.name || item.name}`}
                              className="p-1.5 rounded-lg text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
                <tfoot className="border-t-2 border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950/70">
                  {filteredItems.length < sortedItems.length && (
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-300">
                      <td colSpan={6} className="py-2.5 px-4 text-right font-medium">
                        Subtotal ({filteredItems.length} itens exibidos no filtro)
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-slate-800 dark:text-slate-200 whitespace-nowrap">
                        {formatCurrencyBRL(filteredTotal)}
                      </td>
                      <td />
                    </tr>
                  )}
                  <tr className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    <td colSpan={6} className="py-3.5 px-4 text-right">
                      <span>Total Geral da Compra de Estoque</span>
                      <span className="ml-2 text-xs font-normal text-slate-500 dark:text-slate-400">
                        ({pricedItemsCount} de {sortedItems.length} itens com valor)
                      </span>
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono tabular-nums text-base font-bold text-teal-700 dark:text-teal-400 whitespace-nowrap">
                      {formatCurrencyBRL(draftGrandTotal)}
                    </td>
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>

          {/* Sticky Unsaved Changes Bar */}
          {dirtyUpdates.length > 0 && (
            <div className="sticky bottom-4 z-20 flex flex-wrap items-center justify-between gap-4 px-5 py-3.5 rounded-xl bg-slate-900 dark:bg-slate-800 text-white shadow-lg border border-slate-700">
              <div className="text-xs space-y-0.5">
                <p className="font-semibold">
                  {dirtyUpdates.length} item(ns) alterado(s) aguardando gravação
                </p>
                <p className="text-slate-300 font-mono tabular-nums">
                  Novo Total Geral da Compra: {formatCurrencyBRL(draftGrandTotal)}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setDrafts({});
                    setOrderDraftIds(null);
                  }}
                  className="px-3 py-1.5 rounded-lg border border-slate-600 text-xs font-medium text-slate-200 hover:bg-slate-700"
                >
                  Descartar
                </button>
                <button
                  type="button"
                  onClick={handleSaveBatch}
                  className="inline-flex items-center gap-2 px-4 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold"
                >
                  <Save className="w-3.5 h-3.5" />
                  Salvar Alterações ({dirtyUpdates.length})
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {/* Export Modal (PDF / Excel + Category Chooser) */}
      {exportModalOpen && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-[2px]"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-xl">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-800">
              <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                Exportar Compra de Estoque ({exportFormat === 'pdf' ? 'PDF' : 'Excel'})
              </h3>
              <button
                type="button"
                onClick={() => setExportModalOpen(false)}
                className="p-2 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 space-y-4">
              {dirtyUpdates.length > 0 && (
                <div className="p-3 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-xs text-amber-900 dark:text-amber-200">
                  A exportação já considera seus valores digitados na tela. Lembre-se de clicar em <strong>Salvar Alterações</strong> para gravá-los no banco.
                </div>
              )}

              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => setExportFormat('pdf')}
                  className={`flex items-center justify-center gap-2 py-2.5 px-3 rounded-lg border text-xs font-semibold transition-colors ${
                    exportFormat === 'pdf'
                      ? 'border-teal-600 bg-teal-50/70 dark:bg-teal-950/50 text-teal-900 dark:text-teal-200'
                      : 'border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300'
                  }`}
                >
                  <FileText className="w-4 h-4" />
                  Relatório em PDF
                </button>
                <button
                  type="button"
                  onClick={() => setExportFormat('excel')}
                  className={`flex items-center justify-center gap-2 py-2.5 px-3 rounded-lg border text-xs font-semibold transition-colors ${
                    exportFormat === 'excel'
                      ? 'border-teal-600 bg-teal-50/70 dark:bg-teal-950/50 text-teal-900 dark:text-teal-200'
                      : 'border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300'
                  }`}
                >
                  <FileSpreadsheet className="w-4 h-4" />
                  Planilha Excel (.xlsx)
                </button>
              </div>

              <div className="space-y-2">
                <label className="flex items-center gap-2.5 p-3 rounded-lg border border-slate-200 dark:border-slate-800 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50">
                  <input
                    type="radio"
                    name="valuationExportMode"
                    checked={exportMode === 'all'}
                    onChange={() => setExportMode('all')}
                    className="text-teal-700 focus:ring-teal-600"
                  />
                  <span className="text-xs font-medium text-slate-800 dark:text-slate-200">
                    Tudo — Exportar todas as categorias ({sortedItems.length} itens · {formatCurrencyBRL(draftGrandTotal)})
                  </span>
                </label>

                <label className="flex items-center gap-2.5 p-3 rounded-lg border border-slate-200 dark:border-slate-800 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50">
                  <input
                    type="radio"
                    name="valuationExportMode"
                    checked={exportMode === 'selected'}
                    onChange={() => setExportMode('selected')}
                    className="text-teal-700 focus:ring-teal-600"
                  />
                  <span className="text-xs font-medium text-slate-800 dark:text-slate-200">
                    Escolher por categoria(s)
                  </span>
                </label>
              </div>

              {exportMode === 'selected' && (
                <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/40 space-y-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-700 dark:text-slate-300">
                      Categorias incluídas:
                    </span>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => setExportSelectedCategories([...allCategories])}
                        className="text-teal-700 dark:text-teal-400 hover:underline"
                      >
                        Marcar todas
                      </button>
                      <button
                        type="button"
                        onClick={() => setExportSelectedCategories([])}
                        className="text-slate-500 hover:underline"
                      >
                        Limpar
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-60 overflow-y-auto">
                    {allCategories.map((cat) => {
                      const count = orderedItems.filter((i) => getRowValues(i).category === cat).length;
                      const checked = exportSelectedCategories.includes(cat);
                      return (
                        <label
                          key={cat}
                          className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs text-slate-700 dark:text-slate-300 cursor-pointer"
                        >
                          <span className="flex items-center gap-2 truncate">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleExportCategory(cat)}
                              className="rounded border-slate-300 text-teal-700 focus:ring-teal-600"
                            />
                            <span className="truncate">{cat}</span>
                          </span>
                          <span className="font-mono text-[11px] text-slate-400">{count}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setExportModalOpen(false)}
                  className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={exportMode === 'selected' && exportSelectedCategories.length === 0}
                  onClick={handleConfirmExport}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 dark:bg-teal-600 dark:hover:bg-teal-700 text-white text-xs font-semibold disabled:opacity-50"
                >
                  {exportFormat === 'pdf' ? (
                    <FileText className="w-3.5 h-3.5" />
                  ) : (
                    <FileSpreadsheet className="w-3.5 h-3.5" />
                  )}
                  {exportFormat === 'pdf' ? 'Gerar PDF' : 'Baixar Excel (.xlsx)'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* New Item Modal */}
      {createOpen && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-[2px]"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-xl">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-800">
              <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                Novo Item — Compra de Estoque
              </h3>
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="p-2 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateItemSubmit} className="p-6 space-y-4">
              {formError && (
                <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
                  {formError}
                </div>
              )}

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Ingrediente / Item *
                </label>
                <input
                  type="text"
                  required
                  maxLength={VALIDATION_LIMITS.INVENTORY_NAME_MAX}
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Ex.: Muçarela fatiada"
                  className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-slate-100 focus:border-teal-600 focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Categoria
                    </label>
                    <button
                      type="button"
                      onClick={() => openNewCategoryDialog(true)}
                      className="text-[11px] font-semibold text-teal-700 dark:text-teal-400 hover:underline"
                    >
                      + Nova categoria
                    </button>
                  </div>
                  <select
                    value={newCategory}
                    onChange={(e) => setNewCategory(e.target.value as InventoryCategory)}
                    className="w-full px-3 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-slate-100 focus:border-teal-600 focus:outline-none"
                  >
                    {allCategories.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Unid. *
                  </label>
                  <select
                    value={newUnit}
                    onChange={(e) => setNewUnit(e.target.value as StockValuationUnit)}
                    className="w-full px-3 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm font-mono text-slate-900 dark:text-slate-100 focus:border-teal-600 focus:outline-none"
                  >
                    {STOCK_VALUATION_UNITS.map((u) => (
                      <option key={u} value={u}>
                        {u === 'kg'
                          ? 'kg (por quilo)'
                          : u === 'gr'
                          ? 'gr (gramas ÷ 1.000)'
                          : 'un (unidade)'}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Preço de Custo ({newUnit === 'un' ? 'R$/un' : 'R$/kg'})
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={newUnitCost}
                    onChange={(e) => setNewUnitCost(e.target.value)}
                    className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:border-teal-600 focus:outline-none"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Qtd. em Estoque ({newUnit})
                  </label>
                  <input
                    type="number"
                    step="0.001"
                    min="0"
                    value={newStockQty}
                    onChange={(e) => setNewStockQty(e.target.value)}
                    className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:border-teal-600 focus:outline-none"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between px-3.5 py-2.5 rounded-lg bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 text-xs">
                <span className="text-slate-600 dark:text-slate-400">
                  Valor calculado da linha:
                </span>
                <span className="font-mono tabular-nums font-bold text-teal-700 dark:text-teal-400">
                  {formatCurrencyBRL(modalPreviewValue)}
                </span>
              </div>

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  className="px-4 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="px-4 py-2.5 rounded-lg bg-teal-700 hover:bg-teal-800 dark:bg-teal-600 dark:hover:bg-teal-700 text-white text-sm font-semibold"
                >
                  Revisar Inclusão
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* New Category Modal */}
      {newCatModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-[2px]"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-xl">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-800">
              <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                Nova Categoria de Estoque
              </h3>
              <button
                type="button"
                disabled={newCatBusy}
                onClick={() => setNewCatModalOpen(false)}
                className="p-2 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleCreateCategorySubmit(e)} className="p-6 space-y-4">
              {newCatError && (
                <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
                  {newCatError}
                </div>
              )}

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Nome da categoria *
                </label>
                <input
                  type="text"
                  required
                  autoFocus
                  minLength={VALIDATION_LIMITS.INVENTORY_CATEGORY_MIN}
                  maxLength={VALIDATION_LIMITS.INVENTORY_CATEGORY_MAX}
                  value={newCatName}
                  onChange={(e) => setNewCatName(e.target.value)}
                  placeholder="Ex.: Bebidas, Temperos, Limpeza"
                  className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm text-slate-900 dark:text-slate-100 focus:border-teal-600 focus:outline-none"
                />
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Ficará disponível imediatamente no Inventário e na Compra de Estoque.
                </p>
              </div>

              <div className="flex items-center justify-end gap-3 pt-1">
                <button
                  type="button"
                  disabled={newCatBusy}
                  onClick={() => setNewCatModalOpen(false)}
                  className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={newCatBusy}
                  className="px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 dark:bg-teal-600 dark:hover:bg-teal-700 text-white text-xs font-semibold disabled:opacity-60"
                >
                  {newCatBusy ? 'Criando...' : 'Criar Categoria'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
