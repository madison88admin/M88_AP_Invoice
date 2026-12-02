import prisma, { isDbEnabled } from '../config/database';

export interface VendorMatchResult {
  vendor_id: string;
  vendor_name: string;
  match_type: 'exact' | 'beneficiary' | 'alias' | 'fuzzy' | 'partial' | 'none';
  confidence: number;
}

/**
 * Normalize vendor name for better matching
 * Removes company suffixes, normalizes spacing, handles common variations
 */
function normalizeVendorName(name: string): string {
  return name
    .toUpperCase()
    // Indonesian legal prefix. Treat `PT`, `PT.`, and punctuation variants as
    // equivalent, while retaining the rest of the legal entity name (for
    // example, INDONESIA vs INDONESIA PRIVATE) so distinct SML entities never
    // collapse into one bank record.
    .replace(/^\s*PT\.?\s+/, '')
    .replace(/CO\.?,?\s*LTD\.?/gi, '')
    .replace(/\bLTD\.?/gi, '')
    .replace(/\b(?:LIMITED|CORPORATION|INC|LLC|PTE|SDN|BHD)\b\.?/gi, '')
    .replace(/[.,()]/g, ' ')
    .replace(/-/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * OCR commonly removes all spaces from a supplier header (for example,
 * `VELAVIETNAMPACKAGINGLIMITEDCOMPANY.`). Keep the readable normalization
 * above for display/ranking, but use this compact key only for exact alias
 * corroboration. It is never used as a fuzzy/partial match.
 */
export function compactVendorName(name: string): string {
  return normalizeVendorName(name)
    // OCR may concatenate the legal suffix to the preceding word, so word
    // boundaries are not sufficient here (e.g. PACKAGINGLIMITEDCOMPANY).
    .replace(/(?:LIMITED|CORPORATION|INCORPORATED|CORP|LLC|PTE|SDN|BHD|LTD)/g, '')
    .replace(/[^A-Z0-9]/g, '');
}

function normalizedBankFingerprint(vendor: any): string | null {
  const values = [vendor.beneficiary_name, vendor.bank_name, vendor.account_number, vendor.swift_code, vendor.aba_routing_number]
    .map((value) => String(value || '').trim().toUpperCase());
  if (!values.some(Boolean)) return null;
  return values.join('|');
}

/**
 * Select one canonical candidate only when duplicate master records do not
 * disagree on payment details. Conflicting bank records must be resolved by
 * Accounting/Finance; silently picking the "most complete" record could route
 * money to the wrong account.
 */
function selectSafeCandidate(candidates: any[], sourceName: string): any | null {
  if (candidates.length === 0) return null;

  // Inactive vendor rows are retained for audit/history and may contain old
  // bank details. They must not make an otherwise unambiguous active vendor
  // look ambiguous. Only compare bank fingerprints among active candidates;
  // fall back to historical rows only when no active master row exists.
  const activeCandidates = candidates.filter((candidate) => candidate.is_active !== false);
  const comparableCandidates = activeCandidates.length > 0 ? activeCandidates : candidates;

  const populatedFingerprints = new Set(
    comparableCandidates.map(normalizedBankFingerprint).filter((value): value is string => Boolean(value))
  );
  if (populatedFingerprints.size > 1) {
    console.warn(`[VendorMatch] Ambiguous vendor "${sourceName}" has conflicting bank records; Accounting/Finance canonical mapping is required.`);
    return null;
  }

  return comparableCandidates[0];
}

async function matchVendorByName(vendorName: string): Promise<VendorMatchResult | null> {
  // Early return if DB is disabled
  if (!isDbEnabled()) {
    console.log('[VendorMatch] DB disabled, skipping vendor lookup');
    return null;
  }

  const normalizedInput = normalizeVendorName(vendorName);

  try {
    // Step 1: Exact match on Vendor.name (with normalization)
    const allVendors = (await prisma.vendor.findMany({ where: { is_active: true } }))
      .filter((vendor: any) => vendor.is_active !== false);
    
    const rankVendor = (vendor: any) => {
      const bankCompleteness = [vendor.beneficiary_name, vendor.bank_name, vendor.account_number, vendor.swift_code]
        .filter((value) => typeof value === 'string' ? value.trim().length > 0 : Boolean(value)).length;
      return (vendor.is_active === false ? 0 : 100) + bankCompleteness;
    };
    const rankedVendors = [...allVendors].sort((a: any, b: any) => rankVendor(b) - rankVendor(a));

    const exactCandidates = rankedVendors.filter((vendor: any) =>
      normalizeVendorName(vendor.name) === normalizedInput
    );
    const exactVendor = selectSafeCandidate(exactCandidates, vendorName);
    if (exactVendor) {
      return {
        vendor_id: exactVendor.id,
        vendor_name: exactVendor.name,
        match_type: 'exact',
        confidence: 1.0,
      };
    }
    if (exactCandidates.length > 0) return null;

    // Step 2: Exact match on the vendor's beneficiary/account-holder name.
    // Beneficiary names are a controlled vendor-master identifier because
    // suppliers may invoice under the account-holder name while retaining the
    // same bank account details.
    const beneficiaryCandidates = rankedVendors.filter((vendor: any) =>
      typeof vendor.beneficiary_name === 'string' &&
      vendor.beneficiary_name.trim().length > 0 &&
      normalizeVendorName(vendor.beneficiary_name) === normalizedInput
    );
    const beneficiaryVendor = selectSafeCandidate(beneficiaryCandidates, vendorName);
    if (beneficiaryVendor) {
      return {
        vendor_id: beneficiaryVendor.id,
        vendor_name: beneficiaryVendor.name,
        match_type: 'beneficiary',
        confidence: 0.98,
      };
    }
    if (beneficiaryCandidates.length > 0) return null;

    // Step 3: Exact match on Vendor.name_aliases array
    const aliasCandidates = rankedVendors.filter((vendor: any) =>
      (vendor.name_aliases || []).some((alias: string) => normalizeVendorName(alias) === normalizedInput)
    );
    const aliasVendor = selectSafeCandidate(aliasCandidates, vendorName);
    if (aliasVendor) {
      return {
        vendor_id: aliasVendor.id,
        vendor_name: aliasVendor.name,
        match_type: 'alias',
        confidence: 0.95,
      };
    }
    if (aliasCandidates.length > 0) return null;

    // Step 4: Exact compact match for OCR headers that lost spaces or
    // punctuation. Require a reasonably long key so short names cannot
    // accidentally collide; conflicting bank masters remain unresolved.
    const compactInput = compactVendorName(vendorName);
    if (compactInput.length >= 8) {
      const compactCandidates = rankedVendors.filter((vendor: any) =>
        [vendor.name, vendor.beneficiary_name, ...(vendor.name_aliases || [])]
          .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
          .some((value) => compactVendorName(value) === compactInput)
      );
      const compactVendor = selectSafeCandidate(compactCandidates, vendorName);
      if (compactVendor) {
        return {
          vendor_id: compactVendor.id,
          vendor_name: compactVendor.name,
          match_type: 'alias',
          confidence: 0.93,
        };
      }
      if (compactCandidates.length > 0) return null;
    }

    // Step 5: Fuzzy match (Levenshtein distance ≤ 3, case-insensitive)
    for (const vendor of rankedVendors) {
      const candidateNames = [vendor.name, vendor.beneficiary_name].filter(
        (value): value is string => typeof value === 'string' && value.trim().length > 0
      );
      for (const candidateName of candidateNames) {
        const normalizedCandidate = normalizeVendorName(candidateName);
        const distance = levenshteinDistance(normalizedInput, normalizedCandidate);
        if (distance <= 3) {
          const confidence = 1 - (distance / Math.max(normalizedInput.length, normalizedCandidate.length));
          return {
            vendor_id: vendor.id,
            vendor_name: vendor.name,
            match_type: 'fuzzy',
            confidence,
          };
        }
      }
    }

    // Step 6: Partial match on key tokens from either the canonical vendor or
    // the beneficiary name.
    const inputTokens = normalizedInput.split(/\s+/).filter(t => t.length > 2);
    for (const vendor of rankedVendors) {
      const candidateNames = [vendor.name, vendor.beneficiary_name].filter(
        (value): value is string => typeof value === 'string' && value.trim().length > 0
      );
      for (const candidateName of candidateNames) {
        const normalizedCandidate = normalizeVendorName(candidateName);
        const candidateTokens = normalizedCandidate.split(/\s+/).filter(t => t.length > 2);
        const commonTokens = inputTokens.filter(token =>
          candidateTokens.some(candidateToken => candidateToken.includes(token) || token.includes(candidateToken))
        );

        if (commonTokens.length >= 2) {
          const confidence = commonTokens.length / Math.max(inputTokens.length, candidateTokens.length);
          return {
            vendor_id: vendor.id,
            vendor_name: vendor.name,
            match_type: 'partial',
            confidence,
          };
        }
      }
    }

    // Step 5: No match found - return null instead of throwing error
    console.warn(`[VendorMatch] No matching vendor found for "${vendorName}"`);
    return null;
  } catch (err) {
    console.warn('[VendorMatch] DB not available, skipping vendor lookup:', err);
    // Return null instead of throwing error - vendor matching is optional
    return null;
  }
}

/**
 * Match an invoice to the vendor master using the OCR vendor name first and
 * the extracted beneficiary/account-holder name as a safe fallback. This is
 * intentionally read-only: matching never changes the vendor master.
 */
export async function matchVendor(vendorName: string | null | undefined, beneficiaryName?: string | null): Promise<VendorMatchResult | null> {
  const primaryName = typeof vendorName === 'string' ? vendorName.trim() : '';
  const fallbackName = typeof beneficiaryName === 'string' ? beneficiaryName.trim() : '';

  if (primaryName) {
    const primaryMatch = await matchVendorByName(primaryName);
    if (primaryMatch || !fallbackName || normalizeVendorName(primaryName) === normalizeVendorName(fallbackName)) {
      return primaryMatch;
    }
  }

  return fallbackName ? matchVendorByName(fallbackName) : null;
}

/**
 * Try to match a vendor by name. Unknown vendors are never auto-created:
 * vendor-master creation is restricted to Accounting.
 */
export async function matchOrCreateVendor(
  vendorName: string | null | undefined,
  bankInfo?: { beneficiary_name?: string; bank_name?: string; swift_code?: string; account_number?: string }
): Promise<{ vendor_id: string; vendor_name: string; auto_created: boolean } | null> {
  if (!isDbEnabled()) {
    return null;
  }

  // Try matching first
  const match = await matchVendor(vendorName, bankInfo?.beneficiary_name);
  if (match) {
    // OCR/vendor matching is read-only. Beneficiary and bank fields are
    // financial master data and may only be changed through the controlled
    // Accounting vendor workflow.
    return { vendor_id: match.vendor_id, vendor_name: match.vendor_name, auto_created: false };
  }

  console.warn(`[VendorMatch] Unknown vendor "${vendorName || bankInfo?.beneficiary_name || '未-identified'}" requires Accounting master-list creation`);
  return null;
}

/**
 * Return the single system placeholder used for invoice records whose
 * supplier cannot yet be matched. The placeholder is seeded by migration;
 * this function is intentionally read-only so OCR can never create a Vendor
 * Master row. The original supplier name remains on Invoice.vendor_name_raw.
 */
export async function getUnknownVendorPlaceholder(): Promise<string | null> {
  if (!isDbEnabled()) return null;
  try {
    const existing = await prisma.vendor.findFirst({ where: { name: 'UNKNOWN VENDOR' }, select: { id: true } });
    return existing?.id || null;
  } catch (error) {
    console.warn('[VendorMatch] Unable to resolve the UNKNOWN VENDOR placeholder:', error);
    return null;
  }
}

function levenshteinDistance(str1: string, str2: string): number {
  const matrix = [];

  for (let i = 0; i <= str2.length; i++) {
    matrix[i] = [i];
  }

  for (let j = 0; j <= str1.length; j++) {
    matrix[0][j] = j;
  }

  for (let i = 1; i <= str2.length; i++) {
    for (let j = 1; j <= str1.length; j++) {
      if (str2.charAt(i - 1) === str1.charAt(j - 1)) {
        matrix[i][j] = matrix[i - 1][j - 1];
      } else {
        matrix[i][j] = Math.min(
          matrix[i - 1][j - 1] + 1,
          matrix[i][j - 1] + 1,
          matrix[i - 1][j] + 1
        );
      }
    }
  }

  return matrix[str2.length][str1.length];
}

export async function getVendorSuggestions(searchTerm: string, limit: number = 5) {
  // Early return if DB is disabled
  if (!isDbEnabled()) {
    console.log('[VendorMatch] DB disabled, skipping vendor suggestions');
    return [];
  }

  const normalizedSearch = searchTerm.toUpperCase().trim();

  // If no search term, return all vendors up to limit
  if (!normalizedSearch) {
    const vendors = await prisma.vendor.findMany({
      take: limit,
      orderBy: { name: 'asc' },
    });
    return vendors.map(vendor => ({
      id: vendor.id,
      name: vendor.name,
      aliases: vendor.name_aliases,
      confidence: 0,
    }));
  }

  const vendors = await prisma.vendor.findMany({
    where: {
      OR: [
        {
          name: {
            contains: searchTerm,
            mode: 'insensitive',
          },
        },
        {
          beneficiary_name: {
            contains: searchTerm,
            mode: 'insensitive',
          },
        },
        {
          name_aliases: {
            hasSome: [searchTerm],
          },
        },
      ],
    },
    take: limit,
  });

  return vendors.map(vendor => ({
    id: vendor.id,
    name: vendor.name,
    aliases: vendor.name_aliases,
    confidence: calculateMatchConfidence(normalizedSearch, vendor),
  })).sort((a, b) => b.confidence - a.confidence);
}

function calculateMatchConfidence(searchTerm: string, vendor: any): number {
  const vendorName = vendor.name.toUpperCase();
  const beneficiaryName = String(vendor.beneficiary_name || '').toUpperCase();
  
  if (vendorName === searchTerm) return 1.0;
  if (beneficiaryName && beneficiaryName === searchTerm) return 0.98;
  if (vendor.name_aliases.some((alias: string) => alias.toUpperCase() === searchTerm)) return 0.95;
  
  const distance = levenshteinDistance(searchTerm, vendorName);
  if (distance <= 3) return 1 - (distance / Math.max(searchTerm.length, vendorName.length));

  if (beneficiaryName) {
    const beneficiaryDistance = levenshteinDistance(searchTerm, beneficiaryName);
    if (beneficiaryDistance <= 3) return 0.98 - (beneficiaryDistance / Math.max(searchTerm.length, beneficiaryName.length));
  }
  
  const searchTokens = searchTerm.split(/\s+/).filter((t: string) => t.length > 2);
  const vendorTokens = vendorName.split(/\s+/).filter((t: string) => t.length > 2);
  const commonTokens = searchTokens.filter((token: string) => 
    vendorTokens.some((vToken: string) => vToken.includes(token) || token.includes(vToken))
  );
  
  if (commonTokens.length >= 2) {
    return commonTokens.length / Math.max(searchTokens.length, vendorTokens.length);
  }

  if (beneficiaryName) {
    const beneficiaryTokens = beneficiaryName.split(/\s+/).filter((t: string) => t.length > 2);
    const beneficiaryCommonTokens = searchTokens.filter((token: string) =>
      beneficiaryTokens.some((beneficiaryToken: string) => beneficiaryToken.includes(token) || token.includes(beneficiaryToken))
    );
    if (beneficiaryCommonTokens.length >= 2) {
      return beneficiaryCommonTokens.length / Math.max(searchTokens.length, beneficiaryTokens.length);
    }
  }
  
  return 0;
}
