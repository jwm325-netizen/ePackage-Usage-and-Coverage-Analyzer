import React, { useState, useCallback } from 'react';
import { createRoot } from 'react-dom/client';

// Robust CSV parser that handles quoted fields, escaped quotes, empty fields, and BOM.
const parseCsvRow = (row: string): string[] => {
  const values = [];
  let currentVal = '';
  let inQuotes = false;
  for (let i = 0; i < row.length; i++) {
    const char = row[i];
    if (char === '"') {
      if (inQuotes && row[i+1] === '"') {
        // This is an escaped quote
        currentVal += '"';
        i++; // Skip the second quote of the pair
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === ',' && !inQuotes) {
      values.push(currentVal.trim());
      currentVal = '';
    } else {
      currentVal += char;
    }
  }
  values.push(currentVal.trim()); // Add the last value
  return values;
}

const parseCSV = (str: string): Record<string, string>[] => {
  str = str.replace(/^\uFEFF/, '').trim(); // Remove BOM and trim whitespace
  const lines = str.split(/\r?\n/);
  if (lines.length < 2) return [];

  const headers = parseCsvRow(lines.shift()!);
  const result: Record<string, string>[] = [];

  for (const line of lines) {
    if (line.trim() === '') continue;
    const values = parseCsvRow(line);
    const obj: Record<string, string> = {};
    for (let i = 0; i < headers.length; i++) {
      obj[headers[i]] = values[i] || '';
    }
    result.push(obj);
  }
  return result;
}

// Helper function to convert embargo strings to a comparable number of days.
const parseEmbargoToDays = (embargoStr: string): number => {
    if (!embargoStr || typeof embargoStr !== 'string') {
        return Infinity; 
    }
    const match = embargoStr.match(/(\d+)\s*(Year|Month|Day)s?/i);
    if (!match) {
        return Infinity;
    }

    const value = parseInt(match[1], 10);
    const unit = match[2].toLowerCase();

    switch (unit) {
        case 'year':
            return value * 365;
        case 'month':
            return value * 30; // Approximation is fine for comparison
        case 'day':
            return value;
        default:
            return Infinity;
    }
};

type DateRange = { start: Date; end: Date };

// More robust date parser for multiple formats
const parseDate = (dateStr: string): Date | null => {
    if (!dateStr || typeof dateStr !== 'string') return null;

    // Try M/D/YYYY
    let parts = dateStr.split('/');
    if (parts.length === 3) {
        const month = parseInt(parts[0], 10);
        const day = parseInt(parts[1], 10);
        const year = parseInt(parts[2], 10);
        if (!isNaN(month) && !isNaN(day) && !isNaN(year) && year > 1000) {
            return new Date(Date.UTC(year, month - 1, day));
        }
    }

    // Try YYYY-MM-DD
    parts = dateStr.split('-');
    if (parts.length === 3) {
        const year = parseInt(parts[0], 10);
        const month = parseInt(parts[1], 10);
        const day = parseInt(parts[2], 10);
        if (!isNaN(year) && !isNaN(month) && !isNaN(day) && year > 1000) {
            return new Date(Date.UTC(year, month - 1, day));
        }
    }
    
    return null; // Return null if no format matches
};


const formatDate = (date: Date): string => {
    if (date.getUTCFullYear() === 9999) {
        return 'To Present';
    }
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    const year = date.getUTCFullYear();
    return `${month}/${day}/${year}`;
};

const summarizeCoverage = (rows: Record<string, string>[]): string => {
    if (!rows || rows.length === 0) {
        return '';
    }

    const presentDate = new Date(Date.UTC(9999, 11, 31));

    const ranges: DateRange[] = rows
        .map(row => {
            const startStr = row.CoverageBegin;
            const endStr = row.CoverageEnd;

            if (!startStr) return null;
            
            const startDate = parseDate(startStr);
            const endDate = (endStr.toLowerCase().trim() === 'to present' || !endStr) ? presentDate : parseDate(endStr);
            
            if (!startDate || !endDate) return null;

            return { start: startDate, end: endDate };
        })
        .filter((r): r is DateRange => r !== null);

    if (ranges.length === 0) {
        return '';
    }

    ranges.sort((a, b) => a.start.getTime() - b.start.getTime());

    const mergedRanges: DateRange[] = [];
    if (ranges.length > 0) {
        let currentMerge = { ...ranges[0] };

        for (let i = 1; i < ranges.length; i++) {
            const nextRange = ranges[i];
            const oneDay = 24 * 60 * 60 * 1000;

            if (nextRange.start.getTime() <= currentMerge.end.getTime() + oneDay) {
                if (nextRange.end > currentMerge.end) {
                    currentMerge.end = nextRange.end;
                }
            } else {
                mergedRanges.push(currentMerge);
                currentMerge = { ...nextRange };
            }
        }
        mergedRanges.push(currentMerge);
    }

    return mergedRanges
        .map(range => `${formatDate(range.start)} - ${formatDate(range.end)}`)
        .join('; ');
};


const App: React.FC = () => {
    const [file, setFile] = useState<File | null>(null);
    const [usageFile, setUsageFile] = useState<File | null>(null);
    const [isProcessing, setIsProcessing] = useState<boolean>(false);
    const [results, setResults] = useState<Record<string, any>[]>([]);
    const [headers, setHeaders] = useState<string[]>([]);
    const [error, setError] = useState<string>('');

    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        setResults([]);
        setHeaders([]);
        setError('');
        if (e.target.files && e.target.files[0]) {
            setFile(e.target.files[0]);
        }
    };
    
    const handleUsageFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        setResults([]);
        setHeaders([]);
        setError('');
        if (e.target.files && e.target.files[0]) {
            setUsageFile(e.target.files[0]);
        }
    };

    const processData = useCallback(async () => {
        if (!file) {
            setError('Please select a coverage file first.');
            return;
        }

        setIsProcessing(true);
        setError('');
        setResults([]);
        setHeaders([]);

        try {
            // Process Usage Data first (if it exists)
            const usageMap = new Map<string, { total: number; years: Set<number> }>();
            if (usageFile) {
                const usageText = await usageFile.text();
                const usageData = parseCSV(usageText);
                
                for (const row of usageData) {
                    const tags = row.Tags || '';
                    const kbidMatch = tags.match(/EBSCO-KBID \/ (\d+)/);
                    if (!kbidMatch) continue;
                    const kbid = kbidMatch[1];

                    let totalUsage = 0;
                    const usageYears = new Set<number>();

                    for (const key in row) {
                        if (key.startsWith('Unique_Item_Requests / ')) {
                            const year = parseInt(key.replace('Unique_Item_Requests / ', ''), 10);
                            const requests = parseInt(row[key], 10) || 0;
                            if (!isNaN(year) && requests > 0) {
                                totalUsage += requests;
                                usageYears.add(year);
                            }
                        }
                    }
                    if (totalUsage > 0) {
                        usageMap.set(kbid, { total: totalUsage, years: usageYears });
                    }
                }
            }
            
            // Process Coverage Data
            const csvText = await file.text();
            const data = parseCSV(csvText);

            if (data.length === 0) {
                throw new Error('Coverage CSV file is empty or could not be parsed.');
            }

            const initialPackageId = data[0].PackageID;
            if (!initialPackageId) {
                throw new Error('Could not determine PackageID from the first row of the coverage file.');
            }
            
            const groupedByKbid = new Map<string, Record<string, string>[]>();
            data.forEach(row => {
                const kbid = row.KBID;
                if (kbid) {
                    if (!groupedByKbid.has(kbid)) {
                        groupedByKbid.set(kbid, []);
                    }
                    groupedByKbid.get(kbid)!.push(row);
                }
            });

            const baseRows = data.filter(row => row.PackageID === initialPackageId);
            const uniqueKbidsFromBase = [...new Set(baseRows.map(row => row.KBID))];
            
            const initialVendorName = baseRows.length > 0 ? baseRows[0].VendorName : '';

            const allOtherVendors = new Set<string>();
            uniqueKbidsFromBase.forEach(kbid => {
                groupedByKbid.get(kbid)?.forEach(row => {
                    if (row.PackageID !== initialPackageId && row.VendorName && row.VendorName !== initialVendorName) {
                        allOtherVendors.add(row.VendorName);
                    }
                });
            });

            const sortedVendors = Array.from(allOtherVendors).sort();
            
            const baseHeaders = ['Title', 'KBID', 'Total Unique Item Requests', 'Usage Year Range', 'Vendor Name', 'Analyzed Package', 'Coverage', 'Embargo'];
            const dynamicHeaders = sortedVendors.flatMap(vendor => [`${vendor} Coverage`, `${vendor} Embargo`]);
            setHeaders([...baseHeaders, ...dynamicHeaders]);
            
            const finalResults: Record<string, any>[] = [];

            for (const kbid of uniqueKbidsFromBase) {
                 const rowsForKbid = groupedByKbid.get(kbid) || [];
                 const initialRows = rowsForKbid.filter(r => r.PackageID === initialPackageId);
                 if (initialRows.length === 0) continue;
                 const baseRow = initialRows[0];

                 // Summarize initial package info
                 const initialEmbargos = initialRows.map(r => r.Embargo || '').filter(e => e);
                 let summarizedInitialEmbargo = '';
                 if (initialEmbargos.length < initialRows.length) {
                     summarizedInitialEmbargo = '';
                 } else {
                     const uniqueEmbargos = [...new Set(initialEmbargos)];
                     if (uniqueEmbargos.length === 1) {
                         summarizedInitialEmbargo = uniqueEmbargos[0];
                     } else {
                         summarizedInitialEmbargo = uniqueEmbargos.reduce((shortest, current) => {
                             return parseEmbargoToDays(current) < parseEmbargoToDays(shortest) ? current : shortest;
                         });
                     }
                 }
                 
                 // Get Usage Data
                const usageStats = usageMap.get(kbid);
                const totalUsage = usageStats ? usageStats.total : 0;
                let usageYearRange = '';
                if (usageStats && usageStats.years.size > 0) {
                    const years = Array.from(usageStats.years).sort((a, b) => a - b);
                    const minYear = years[0];
                    const maxYear = years[years.length - 1];
                    usageYearRange = minYear === maxYear ? `${minYear}` : `${minYear} - ${maxYear}`;
                }


                 const resultRow: Record<string, any> = {
                     'Title': baseRow.Title,
                     'KBID': baseRow.KBID,
                     'Total Unique Item Requests': totalUsage,
                     'Usage Year Range': usageYearRange,
                     'Vendor Name': baseRow.VendorName,
                     'Analyzed Package': [...new Set(initialRows.map(r => r.PackageName))].join('; '),
                     'Coverage': summarizeCoverage(initialRows),
                     'Embargo': summarizedInitialEmbargo,
                 };

                 sortedVendors.forEach(vendor => {
                     const otherVendorRows = rowsForKbid.filter(r => r.VendorName === vendor);
                     
                     if (otherVendorRows.length > 0) {
                        resultRow[`${vendor} Coverage`] = summarizeCoverage(otherVendorRows);
                        const embargos = otherVendorRows.map(r => r.Embargo || '');
                        if (embargos.some(e => e === '')) {
                             resultRow[`${vendor} Embargo`] = '';
                        } else {
                            const uniqueEmbargos = [...new Set(embargos.filter(e => e))];
                            if (uniqueEmbargos.length === 1) {
                                resultRow[`${vendor} Embargo`] = uniqueEmbargos[0];
                            } else if (uniqueEmbargos.length > 1) {
                                resultRow[`${vendor} Embargo`] = uniqueEmbargos.reduce((shortest, current) => {
                                   return parseEmbargoToDays(current) < parseEmbargoToDays(shortest) ? current : shortest;
                                });
                            } else {
                                resultRow[`${vendor} Embargo`] = '';
                            }
                        }
                     } else {
                        resultRow[`${vendor} Coverage`] = '';
                        resultRow[`${vendor} Embargo`] = '';
                     }
                 });
                 finalResults.push(resultRow);
            }
            
            setResults(finalResults);

        } catch (e: any) {
            setError(`Processing failed: ${e.message}`);
        } finally {
            setIsProcessing(false);
        }
    }, [file, usageFile]);

    const downloadCSV = () => {
        if (results.length === 0) return;

        const csvHeader = headers.join(',') + '\n';
        const csvBody = results.map(row => 
            headers.map(header => {
                let value = row[header] === 0 ? 0 : (row[header] || '');
                if (typeof value === 'string' && /[",\n]/.test(value)) {
                    value = value.replace(/"/g, '""');
                    return `"${value}"`;
                }
                return value;
            }).join(',')
        ).join('\n');

        const csvContent = csvHeader + csvBody;
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const link = document.createElement('a');
        if (link.download !== undefined) {
            const url = URL.createObjectURL(blob);
            link.setAttribute('href', url);
            link.setAttribute('download', `summary_${file?.name || 'export.csv'}`);
            link.style.visibility = 'hidden';
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
        }
    };
    
    return (
        <div className="container">
            <h1>Package Usage and Coverage Analyzer</h1>
            <div className="controls">
                <div className="control-group">
                    <label htmlFor="file-upload">1. Upload Coverage CSV</label>
                    <input id="file-upload" className="input" type="file" accept=".csv" onChange={handleFileChange} />
                </div>
                 <div className="control-group">
                    <label htmlFor="usage-file-upload">2. Upload Usage CSV (Optional)</label>
                    <input id="usage-file-upload" className="input" type="file" accept=".csv" onChange={handleUsageFileChange} />
                </div>
                <button 
                    className="btn btn-primary"
                    onClick={processData} 
                    disabled={!file || isProcessing}
                >
                    {isProcessing ? 'Processing...' : '3. Process Files'}
                </button>
            </div>

            {error && <p className="error">{error}</p>}
            
            {isProcessing && <div className="spinner">Processing your file(s), please wait...</div>}

            {results.length > 0 && (
                <>
                    <div className="results-header">
                        <h2>Summary Results</h2>
                        <button className="btn btn-secondary" onClick={downloadCSV}>Download Results as CSV</button>
                    </div>
                    <div className="table-container">
                        <table>
                            <thead>
                                <tr>
                                    {headers.map(header => <th key={header}>{header}</th>)}
                                </tr>
                            </thead>
                            <tbody>
                                {results.map((row, index) => (
                                    <tr key={row.KBID || index}>
                                        {headers.map(header => <td key={`${row.KBID}-${header}`}>{row[header]}</td>)}
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </>
            )}
            
            {!isProcessing && !error && results.length === 0 && file && (
                <div className="message">Click "Process Files" to see the summary.</div>
            )}
        </div>
    );
};

const container = document.getElementById('root');
const root = createRoot(container!);
root.render(<React.StrictMode><App /></React.StrictMode>);