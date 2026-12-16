;; dsh-auto-cad delivery readback dump (v0.48.0 D2).
;; The worker sets four globals before loading this file:
;;   dsh-rb-out       absolute output file path (forward slashes)
;;   dsh-rb-docname   FullName of the document to read (forward slashes); read
;;                    only, never changed or saved
;;   dsh-rb-row-limit maximum number of ENT rows to write (bounded readback)
;;   (dsh-rb-* helpers carry their own state; no other global is required)
;;
;; This is a dedicated read-only extraction for cad_deliver. dump.lsp walks one
;; layout's top-level space only; this file walks:
;;   - Model space,
;;   - every paper-space layout Block (all of them, not only the active one),
;;   - every non-layout block definition (including nested DIMENSIONs).
;; Every primary entity becomes one tab-separated ENT row (30 columns below);
;; ATTRIB values owned by an INSERT become ATTR rows after the primary rows so
;; they never disturb the entity list. The table records LAYER / DIMSTYLE and a
;; final SUMMARY row follow. The format is a contract with cad-worker.ps1
;; (Op-DeliverReadback); keep the column order stable and append new data only
;; at the end. ASCII only: AutoCAD reads LISP source as ANSI.

;; ENT column order (0-based), tab separated:
;;   0 type            1 handle          2 layer           3 color
;;   4 linetype        5 lineweight      6 x1              7 y1
;;   8 z1              9 x2             10 y2             11 z2
;;   12 radius         13 startAngle     14 endAngle       15 text
;;   16 height         17 rotation       18 closed         19 vertexCount
;;   20 area           21 points         22 blockName/tag  23 dimKind
;;   24 measurement    25 dimStyleName   26 rawFlags       27 textStyleName
;;   28 effectiveName  29 reserved
;; Text/override strings never contain a tab or CR/LF (dsh-rb-text scrubs them).
;; ATTR columns: tag, handle, parentHandle, layer, text, flags, height, x, y,
;; rotation, textStyle, reserved (12 columns after the ATTR marker).
;; SPACE columns: kind (model|layout|block), name, block handle, declared count.
;; LAYER columns: name, color, linetype, lineweight, flags, plot.
;; DIMSTYLE columns: name, handle, code=value, code=value, ...
;; SUMMARY columns: ENT count, skipped(entget nil), truncated(0/1), ATTR count.
;;
;; v0.49.0 G3.5 append-only ACAD_TABLE records (never change ENT/ATTR counts):
;;   TABLE columns: handle, containerKind(model|layout|block), containerName,
;;                  rows, columns, readError (7 columns).
;;   TCELL columns: tableHandle, row(0-based), column(0-based), text.
;;   TABLECELLERR columns: tableHandle, row(0-based), column(0-based), message.
;; A TABLE row is written right after the table's ENT row, followed by one
;; TCELL or TABLECELLERR row per declared cell in row-major order. Cell text
;; and messages are scrubbed by dsh-rb-text (no tab/CR/LF). TABLE/TCELL/
;; TABLECELLERR rows count against dsh-rb-row-limit through *dsh-rb-aux-count*
;; together with ENT rows (ATTR rows stay outside the budget as before); when
;; the budget is exhausted the remainder of the table is omitted and
;; *dsh-rb-truncated* is set, so a partial table can never look complete.

(setq *dsh-rb-count* 0 *dsh-rb-attr-count* 0 *dsh-rb-aux-count* 0
      *dsh-rb-skipped* 0 *dsh-rb-truncated* nil *dsh-rb-table-row-written* nil)

(defun dsh-rb-num (v)
  (if (numberp v) (vl-princ-to-string v) "")
)

(defun dsh-rb-rnum (v / s)
  ;; canonical decimal (no scientific notation, no DIMZIN zeros) - same contract
  ;; as review.lsp's dsh-rnum, local to this program.
  (if (numberp v)
    (progn
      (setq s (vl-string-translate "," "." (rtos v 2 9)))
      (if (vl-string-search "." s)
        (progn
          (setq s (vl-string-right-trim "0" s))
          (if (= (substr s (strlen s) 1) ".")
            (setq s (substr s 1 (1- (strlen s))))
          )
        )
      )
      (cond
        ((= s "") (setq s "0"))
        ((= s "-") (setq s "0"))
        ((= s "-0") (setq s "0"))
        ((= (substr s 1 1) ".") (setq s (strcat "0" s)))
        ((and (> (strlen s) 1) (= (substr s 1 2) "-.")) (setq s (strcat "-0" (substr s 2))))
      )
      s
    )
    ""
  )
)

(defun dsh-rb-deg (r)
  (if (numberp r) (dsh-rb-rnum (* r (/ 180.0 pi))) "")
)

(defun dsh-rb-text (s)
  (cond
    ((null s) "")
    ((= (type s) 'STR)
     (vl-string-translate (chr 9) " "
       (vl-string-translate (chr 10) " "
         (vl-string-translate (chr 13) " " s))))
    ((numberp s) (vl-princ-to-string s))
    ((= (type s) 'ENAME) "")
    (t (dsh-rb-text (vl-princ-to-string s)))
  )
)

;; True when the shared ENT + auxiliary (TABLE/TCELL/TABLECELLERR) row budget
;; is exhausted. ATTR rows do not take part, matching the pre-G3.5 behavior.
(defun dsh-rb-full-p ()
  (>= (+ *dsh-rb-count* *dsh-rb-aux-count*) dsh-rb-row-limit)
)

;; Writes one auxiliary (TABLE/TCELL/TABLECELLERR) row if the budget allows.
;; Returns T when the row was written, nil when the budget was already full
;; (and marks the dump truncated so a half-read table is never complete).
(defun dsh-rb-emit-aux (line)
  (if (dsh-rb-full-p)
    (progn
      (setq *dsh-rb-truncated* T)
      nil
    )
    (progn
      (write-line line *dsh-rb-f*)
      (setq *dsh-rb-aux-count* (1+ *dsh-rb-aux-count*))
      T
    )
  )
)

(defun dsh-rb-mtext (ed / s p)
  ;; MTEXT may be split into several group-3 chunks followed by group 1.
  (setq s "")
  (foreach p ed
    (if (= (car p) 3)
      (setq s (strcat s (dsh-rb-text (cdr p))))
    )
  )
  (setq p (assoc 1 ed))
  (if p
    (setq s (strcat s (dsh-rb-text (cdr p))))
  )
  s
)

;; Pairwise string concatenation: (apply 'strcat ...) is limited to 255 args
;; and a polyline can carry thousands of points.
(defun dsh-rb-join (parts / out)
  (while (cdr parts)
    (setq out nil)
    (while parts
      (if (cdr parts)
        (progn
          (setq out (cons (strcat (car parts) (cadr parts)) out))
          (setq parts (cddr parts))
        )
        (progn
          (setq out (cons (car parts) out))
          (setq parts nil)
        )
      )
    )
    (setq parts (reverse out))
  )
  (if parts (car parts) "")
)

(defun dsh-rb-area (en / r)
  (setq r (vl-catch-all-apply 'vla-get-Area (list (vlax-ename->vla-object en))))
  (if (vl-catch-all-error-p r) "" (dsh-rb-rnum r))
)

(defun dsh-rb-lw-xy (ed / pts it)
  (setq pts nil)
  (foreach it ed
    (if (and (= (car it) 10) (listp (cdr it)))
      (setq pts (cons (cons (cadr it) (caddr it)) pts))
    )
  )
  (reverse pts)
)

(defun dsh-rb-shoelace (pts / sum p q head)
  (setq sum 0.0 p (car pts) head p)
  (foreach q (cdr pts)
    (if (and (numberp (car p)) (numberp (cdr p)) (numberp (car q)) (numberp (cdr q)))
      (setq sum (+ sum (- (* (car p) (cdr q)) (* (car q) (cdr p)))))
    )
    (setq p q)
  )
  (if (and head p (numberp (car head)) (numberp (cdr head)))
    (setq sum (+ sum (- (* (car p) (cdr head)) (* (car head) (cdr p)))))
  )
  (abs (* 0.5 sum))
)

(defun dsh-rb-lw-area (en ed)
  (if (assoc 42 ed)
    (dsh-rb-area en)
    (dsh-rb-rnum (dsh-rb-shoelace (dsh-rb-lw-xy ed)))
  )
)

(defun dsh-rb-lwpts (ed / parts pts it)
  (setq parts nil)
  (foreach it ed
    (if (and (= (car it) 10) (listp (cdr it)))
      (setq parts (cons (strcat (dsh-rb-rnum (cadr it)) "," (dsh-rb-rnum (caddr it)) ",") parts))
    )
  )
  (setq pts (dsh-rb-join (reverse parts)))
  (if (> (strlen pts) 0) (setq pts (substr pts 1 (1- (strlen pts)))))
  (list pts (length parts))
)

(defun dsh-rb-poly-dims (flags)
  (if (or (/= 0 (logand flags 8)) (/= 0 (logand flags 16)) (/= 0 (logand flags 64))) 3 2)
)

(defun dsh-rb-poly-coords-list (en / co)
  (setq co (vl-catch-all-apply 'vla-get-coordinates (list (vlax-ename->vla-object en))))
  (if (vl-catch-all-error-p co)
    nil
    (progn
      (if (= (type co) 'variant) (setq co (vlax-variant-value co)))
      (if (= (type co) 'safearray) (setq co (vlax-safearray->list co)))
      (if (= (type co) 'list) co nil)
    )
  )
)

(defun dsh-rb-poly-nv (en fallback / nv)
  (setq nv (vl-catch-all-apply 'vla-get-NumberOfVertices (list (vlax-ename->vla-object en))))
  (if (or (vl-catch-all-error-p nv) (null nv)) fallback nv)
)

(defun dsh-rb-poly-drop (lst n)
  (while (and lst (> n 0))
    (setq lst (cdr lst) n (1- n))
  )
  lst
)

;; Legacy POLYLINE: (text vertexCount coords dims) in the same style as dump.lsp.
(defun dsh-rb-polypts (en flags / co dims nv per i rest parts text)
  (setq text "" nv 0 dims (dsh-rb-poly-dims flags))
  (setq co (dsh-rb-poly-coords-list en))
  (if co
    (progn
      (setq nv (dsh-rb-poly-nv en 0))
      (setq per 3)
      (if (and (> nv 0) (zerop (rem (length co) nv))) (setq per (/ (length co) nv)))
      (if (< per dims) (setq per dims))
      (if (> (fix (/ (length co) per)) 0)
        (progn
          (if (< nv 1) (setq nv (fix (/ (length co) per))))
          (if (> nv (fix (/ (length co) per))) (setq nv (fix (/ (length co) per))))
        )
      )
      (setq i 0 parts nil rest co)
      (while (and rest (< i nv) (>= (length rest) 2))
        (if (= dims 3)
          (setq parts (cons (strcat (dsh-rb-rnum (car rest)) ","
                                    (dsh-rb-rnum (cadr rest)) ","
                                    (dsh-rb-rnum (if (>= (length rest) 3) (caddr rest) 0.0)) ",") parts))
          (setq parts (cons (strcat (dsh-rb-rnum (car rest)) ","
                                    (dsh-rb-rnum (cadr rest)) ",") parts))
        )
        (setq rest (dsh-rb-poly-drop rest per))
        (setq i (1+ i))
      )
      (setq text (dsh-rb-join (reverse parts)))
      (if (> (strlen text) 0) (setq text (substr text 1 (1- (strlen text)))))
    )
  )
  (list text nv dims)
)

;; Writes ATTR rows for an INSERT that owns attribute instances (entnext chain
;; until SEQEND / ENDBLK). Read-only: entget only.
(defun dsh-rb-write-attrs (en / ed at ad p)
  (setq ed (entget en))
  (if (and ed (= 1 (cdr (assoc 66 ed))))
    (progn
      (setq at (entnext en))
      (while (and at (setq ad (entget at)) (/= (cdr (assoc 0 ad)) "SEQEND") (/= (cdr (assoc 0 ad)) "ENDBLK"))
        (if (= (cdr (assoc 0 ad)) "ATTRIB")
          (progn
            (setq p (cdr (assoc 10 ad)))
            (write-line
              (strcat "ATTR" (chr 9)
                      (dsh-rb-text (cdr (assoc 2 ad))) (chr 9)
                      (dsh-rb-text (cdr (assoc 5 ad))) (chr 9)
                      (dsh-rb-text (cdr (assoc 5 ed))) (chr 9)
                      (dsh-rb-text (cdr (assoc 8 ad))) (chr 9)
                      (dsh-rb-text (cdr (assoc 1 ad))) (chr 9)
                      (dsh-rb-num (cdr (assoc 70 ad))) (chr 9)
                      (dsh-rb-rnum (cdr (assoc 40 ad))) (chr 9)
                      (if (listp p) (dsh-rb-rnum (car p)) "") (chr 9)
                      (if (listp p) (dsh-rb-rnum (cadr p)) "") (chr 9)
                      (dsh-rb-deg (cond ((cdr (assoc 50 ad))) (t 0))) (chr 9)
                      (dsh-rb-text (cdr (assoc 7 ad))) (chr 9)
                      "")
              *dsh-rb-f*)
            (setq *dsh-rb-attr-count* (1+ *dsh-rb-attr-count*))
          )
        )
        (setq at (entnext at))
      )
    )
  )
)

;; Writes one ENT row for a primary entity (definition list ED).
(defun dsh-rb-write-ent (en ed / typ hnd lyr col lty lwt flg x1 y1 z1 x2 y2 z2 rad sa ea txt hgt rot cls vtx ar pts blk dk mes sty tsty eff r p lw)
  (setq typ (dsh-rb-text (cdr (assoc 0 ed)))
        hnd (dsh-rb-text (cdr (assoc 5 ed)))
        lyr (dsh-rb-text (cdr (assoc 8 ed)))
        col (dsh-rb-num (cdr (assoc 62 ed)))
        lty (dsh-rb-text (cdr (assoc 6 ed)))
        lwt (dsh-rb-num (cdr (assoc 370 ed)))
        flg (dsh-rb-num (cdr (assoc 70 ed))))
  (setq x1 "" y1 "" z1 "" x2 "" y2 "" z2 "" rad "" sa "" ea "" txt "" hgt "" rot ""
        cls "" vtx "" ar "" pts "" blk "" dk "" mes "" sty "" tsty "" eff "")
  (cond
    ((= typ "LINE")
     (setq p (cdr (assoc 10 ed)))
     (if p (setq x1 (dsh-rb-rnum (car p)) y1 (dsh-rb-rnum (cadr p)) z1 (dsh-rb-rnum (if (caddr p) (caddr p) 0.0))))
     (setq p (cdr (assoc 11 ed)))
     (if p (setq x2 (dsh-rb-rnum (car p)) y2 (dsh-rb-rnum (cadr p)) z2 (dsh-rb-rnum (if (caddr p) (caddr p) 0.0)))))
    ((= typ "CIRCLE")
     (setq p (cdr (assoc 10 ed)))
     (if p (setq x1 (dsh-rb-rnum (car p)) y1 (dsh-rb-rnum (cadr p)) z1 (dsh-rb-rnum (if (caddr p) (caddr p) 0.0))))
     (setq rad (dsh-rb-rnum (cdr (assoc 40 ed)))))
    ((= typ "ARC")
     (setq p (cdr (assoc 10 ed)))
     (if p (setq x1 (dsh-rb-rnum (car p)) y1 (dsh-rb-rnum (cadr p)) z1 (dsh-rb-rnum (if (caddr p) (caddr p) 0.0))))
     (setq rad (dsh-rb-rnum (cdr (assoc 40 ed))))
     (setq sa (dsh-rb-deg (cdr (assoc 50 ed))) ea (dsh-rb-deg (cdr (assoc 51 ed)))))
    ((= typ "LWPOLYLINE")
     (setq r (dsh-rb-lwpts ed))
     (setq pts (car r) vtx (itoa (cadr r)))
     (setq cls (if (= 1 (logand 1 (cond ((cdr (assoc 70 ed))) (t 0)))) "1" "0"))
     (setq ar (dsh-rb-lw-area en ed)))
    ((= typ "POLYLINE")
     (setq lw (cond ((cdr (assoc 70 ed))) (t 0)))
     (setq r (dsh-rb-polypts en lw))
     (setq pts (car r) vtx (itoa (cadr r)))
     (setq cls (if (= 1 (logand 1 lw)) "1" "0"))
     (setq ar (dsh-rb-area en)))
    ((= typ "TEXT")
     (setq txt (dsh-rb-text (cdr (assoc 1 ed)))
           hgt (dsh-rb-rnum (cdr (assoc 40 ed)))
           rot (dsh-rb-deg (cond ((cdr (assoc 50 ed))) (t 0)))
           tsty (dsh-rb-text (cdr (assoc 7 ed)))
           p (cdr (assoc 10 ed)))
     (if p (setq x1 (dsh-rb-rnum (car p)) y1 (dsh-rb-rnum (cadr p)) z1 (dsh-rb-rnum (if (caddr p) (caddr p) 0.0)))))
    ((= typ "MTEXT")
     (setq txt (dsh-rb-mtext ed)
           hgt (dsh-rb-rnum (cdr (assoc 40 ed)))
           rot (dsh-rb-deg (cond ((cdr (assoc 50 ed))) (t 0)))
           tsty (dsh-rb-text (cdr (assoc 7 ed)))
           p (cdr (assoc 10 ed)))
     (if p (setq x1 (dsh-rb-rnum (car p)) y1 (dsh-rb-rnum (cadr p)) z1 (dsh-rb-rnum (if (caddr p) (caddr p) 0.0)))))
    ((= typ "ATTRIB")
     (setq txt (dsh-rb-text (cdr (assoc 1 ed)))
           hgt (dsh-rb-rnum (cdr (assoc 40 ed)))
           rot (dsh-rb-deg (cond ((cdr (assoc 50 ed))) (t 0)))
           tsty (dsh-rb-text (cdr (assoc 7 ed)))
           blk (dsh-rb-text (cdr (assoc 2 ed)))
           p (cdr (assoc 10 ed)))
     (if p (setq x1 (dsh-rb-rnum (car p)) y1 (dsh-rb-rnum (cadr p)) z1 (dsh-rb-rnum (if (caddr p) (caddr p) 0.0)))))
    ((= typ "ATTDEF")
     (setq txt (dsh-rb-text (cdr (assoc 1 ed)))
           hgt (dsh-rb-rnum (cdr (assoc 40 ed)))
           rot (dsh-rb-deg (cond ((cdr (assoc 50 ed))) (t 0)))
           tsty (dsh-rb-text (cdr (assoc 7 ed)))
           blk (dsh-rb-text (cdr (assoc 2 ed)))
           p (cdr (assoc 10 ed)))
     (if p (setq x1 (dsh-rb-rnum (car p)) y1 (dsh-rb-rnum (cadr p)) z1 (dsh-rb-rnum (if (caddr p) (caddr p) 0.0)))))
    ((= typ "POINT")
     (setq p (cdr (assoc 10 ed)))
     (if p (setq x1 (dsh-rb-rnum (car p)) y1 (dsh-rb-rnum (cadr p)) z1 (dsh-rb-rnum (if (caddr p) (caddr p) 0.0)))))
    ((= typ "INSERT")
     (setq blk (dsh-rb-text (cdr (assoc 2 ed)))
           p (cdr (assoc 10 ed)))
     (if p (setq x1 (dsh-rb-rnum (car p)) y1 (dsh-rb-rnum (cadr p)) z1 (dsh-rb-rnum (if (caddr p) (caddr p) 0.0))))
     (setq eff (vl-catch-all-apply 'vla-get-EffectiveName (list (vlax-ename->vla-object en))))
     (if (or (vl-catch-all-error-p eff) (null eff)) (setq eff blk) (setq eff (dsh-rb-text eff))))
    ((= typ "DIMENSION")
     (setq txt (dsh-rb-text (cdr (assoc 1 ed)))
           dk (itoa (logand 7 (cond ((cdr (assoc 70 ed))) (t 0))))
           sty (dsh-rb-text (cdr (assoc 3 ed))))
     (setq mes (dsh-rb-rnum (cdr (assoc 42 ed))))
     (if (= mes "")
       (progn
         (setq r (vl-catch-all-apply 'vla-get-Measurement (list (vlax-ename->vla-object en))))
         (if (and (not (vl-catch-all-error-p r)) (numberp r)) (setq mes (dsh-rb-rnum r)))
       )
     )
     (setq p (cdr (assoc 10 ed)))
     (if p (setq x1 (dsh-rb-rnum (car p)) y1 (dsh-rb-rnum (cadr p)) z1 (dsh-rb-rnum (if (caddr p) (caddr p) 0.0)))))
  )
  (write-line
    (strcat "ENT" (chr 9)
            typ (chr 9) hnd (chr 9) lyr (chr 9) col (chr 9) lty (chr 9) lwt (chr 9)
            x1 (chr 9) y1 (chr 9) z1 (chr 9) x2 (chr 9) y2 (chr 9) z2 (chr 9)
            rad (chr 9) sa (chr 9) ea (chr 9) txt (chr 9) hgt (chr 9) rot (chr 9)
            cls (chr 9) vtx (chr 9) ar (chr 9) pts (chr 9) blk (chr 9) dk (chr 9)
            mes (chr 9) sty (chr 9) flg (chr 9) tsty (chr 9) eff (chr 9) "")
    *dsh-rb-f*)
  (setq *dsh-rb-count* (1+ *dsh-rb-count*))
)

;; Writes the TABLE/TCELL/TABLECELLERR rows for one ACAD_TABLE entity.
;; EN is the table entity, HND its handle, KIND model|layout|block and CNAME
;; the container name (already scrubbed). Object/Rows/Columns failures are
;; reported as a TABLE row with rows=0, columns=0 and a non-empty readError;
;; a failing GetText becomes a TABLECELLERR row (never a silent empty cell).
;; Only the shared row budget may cut the cell loop short, and that always
;; sets *dsh-rb-truncated*. Never touches *dsh-rb-count* or ATTR counters.
(defun dsh-rb-write-acadtable (en hnd kind cname / obj rows cols rerr r c val msg cut)
  (if (dsh-rb-full-p)
    (setq *dsh-rb-truncated* T)
    (progn
      (setq rows 0 cols 0 rerr "")
      (setq obj (vl-catch-all-apply 'vlax-ename->vla-object (list en)))
      (if (or (vl-catch-all-error-p obj) (null obj))
        (setq rerr (if (vl-catch-all-error-p obj)
                     (vl-catch-all-error-message obj)
                     "ACAD_TABLE is not accessible as an ActiveX object"))
        (progn
          (setq rows (vl-catch-all-apply 'vla-get-Rows (list obj)))
          (if (vl-catch-all-error-p rows)
            (progn (setq rerr (vl-catch-all-error-message rows) rows 0))
            (if (or (not (numberp rows)) (< rows 0) (/= rows (fix rows)))
              (progn (setq rerr "ACAD_TABLE Rows is not a non-negative integer" rows 0))
            )
          )
          (setq cols (vl-catch-all-apply 'vla-get-Columns (list obj)))
          (if (vl-catch-all-error-p cols)
            (progn
              (if (= rerr "") (setq rerr (vl-catch-all-error-message cols)))
              (setq cols 0)
            )
            (if (or (not (numberp cols)) (< cols 0) (/= cols (fix cols)))
              (progn
                (if (= rerr "") (setq rerr "ACAD_TABLE Columns is not a non-negative integer"))
                (setq cols 0)
              )
            )
          )
        )
      )
      ;; Any object/Rows/Columns failure is reported as an unreadable table:
      ;; never pair a guessed row/column count with a readError.
      (if (/= rerr "") (setq rows 0 cols 0))
      (setq rows (fix rows) cols (fix cols))
      (if (dsh-rb-full-p)
        (setq *dsh-rb-truncated* T)
        (progn
          ;; Mark the TABLE row as written before emitting it: if write-line
          ;; fails, the wrapper must not emit a second TABLE for this handle.
          (setq *dsh-rb-table-row-written* T)
          (dsh-rb-emit-aux
            (strcat "TABLE" (chr 9) hnd (chr 9) kind (chr 9) cname (chr 9)
                    (itoa rows) (chr 9) (itoa cols) (chr 9) (dsh-rb-text rerr)))
          (if (= rerr "")
            (progn
              (setq r 0 cut nil)
              (while (and (< r rows) (not cut))
                (setq c 0)
                (while (and (< c cols) (not cut))
                  (if (dsh-rb-full-p)
                    (setq cut T)
                    (progn
                      (setq val (vl-catch-all-apply 'vla-gettext (list obj r c)))
                      (if (vl-catch-all-error-p val)
                        (progn
                          (setq msg (vl-catch-all-error-message val))
                          (if (or (null msg) (= msg "")) (setq msg "GetText failed"))
                          (dsh-rb-emit-aux
                            (strcat "TABLECELLERR" (chr 9) hnd (chr 9) (itoa r) (chr 9) (itoa c) (chr 9)
                                    (dsh-rb-text msg)))
                        )
                        (dsh-rb-emit-aux
                          (strcat "TCELL" (chr 9) hnd (chr 9) (itoa r) (chr 9) (itoa c) (chr 9)
                                  (dsh-rb-text val)))
                      )
                      (setq c (1+ c))
                    )
                  )
                )
                (if (not cut) (setq r (1+ r)))
              )
              (if cut (setq *dsh-rb-truncated* T))
            )
          )
        )
      )
    )
  )
)

;; Runs the ACAD_TABLE writer inside a catch-all so one unreadable table never
;; aborts the whole container walk (which would lose every later record). If
;; the failure happened before the TABLE row was emitted, a TABLE row with
;; rows=0, columns=0 and the error message is still written when budget allows.
(defun dsh-rb-table-safe (en hnd kind cname / err)
  (setq *dsh-rb-table-row-written* nil)
  (setq err (vl-catch-all-apply 'dsh-rb-write-acadtable (list en hnd kind cname)))
  (if (vl-catch-all-error-p err)
    (progn
      (setq *dsh-rb-truncated* T)
      (if (not *dsh-rb-table-row-written*)
        (if (not (dsh-rb-full-p))
          (progn
            (setq *dsh-rb-table-row-written* T)
            (dsh-rb-emit-aux
              (strcat "TABLE" (chr 9) hnd (chr 9) kind (chr 9) cname (chr 9) "0" (chr 9) "0" (chr 9)
                      (dsh-rb-text (vl-catch-all-error-message err))))
          )
          nil
        )
        nil
      )
      nil
    )
    err
  )
)

;; Walks one container (model space, a layout block or a block definition).
;; The declared count is the container's Count property at walk start; the
;; worker compares it with the ENT rows actually written.
(defun dsh-rb-walk (container kind name handle / declared obj en ed typ)
  (setq declared (vl-catch-all-apply 'vla-get-Count (list container)))
  (if (vl-catch-all-error-p declared) (setq declared ""))
  (write-line (strcat "SPACE" (chr 9) kind (chr 9) (dsh-rb-text name) (chr 9)
                      (dsh-rb-text handle) (chr 9) (if (= declared "") "" (itoa declared)))
              *dsh-rb-f*)
  (vlax-for obj container
    (if (dsh-rb-full-p)
      (setq *dsh-rb-truncated* T)
      (progn
        (setq en (vlax-vla-object->ename obj))
        (if (setq ed (entget en))
          (progn
            (dsh-rb-write-ent en ed)
            (setq typ (dsh-rb-text (cdr (assoc 0 ed))))
            (if (= typ "INSERT")
              (dsh-rb-write-attrs en)
            )
            ;; G3.5: native tables also keep their regular ENT row above; the
            ;; cell rows below are appended records sharing the row budget.
            (if (= typ "ACAD_TABLE")
              (dsh-rb-table-safe en (dsh-rb-text (cdr (assoc 5 ed))) kind (dsh-rb-text name))
            )
          )
          (setq *dsh-rb-skipped* (1+ *dsh-rb-skipped*))
        )
      )
    )
  )
)

(defun dsh-rb-write-tables (/ lay layName layEd sty styleName ed it p code val)
  (setq lay (tblnext "LAYER" T))
  (while lay
    (setq layName (cdr (assoc 2 lay)))
    (setq layEd (entget (tblobjname "LAYER" layName)))
    (if (null layEd) (setq layEd lay))
    (write-line
      (strcat "LAYER" (chr 9) (dsh-rb-text layName) (chr 9)
              (dsh-rb-num (cdr (assoc 62 layEd))) (chr 9)
              (dsh-rb-text (cdr (assoc 6 layEd))) (chr 9)
              (dsh-rb-num (cdr (assoc 370 layEd))) (chr 9)
              (dsh-rb-num (cdr (assoc 70 layEd))) (chr 9)
              (dsh-rb-num (cdr (assoc 290 layEd))))
      *dsh-rb-f*)
    (setq lay (tblnext "LAYER"))
  )
  (setq sty (tblnext "DIMSTYLE" T))
  (while sty
    (setq styleName (cdr (assoc 2 sty)))
    (setq ed (entget (tblobjname "DIMSTYLE" styleName)))
    (setq it "")
    (if ed
      (progn
        (foreach p ed
          (setq code (car p) val (cdr p))
          (if (and (listp p) (numberp code) (not (member code '(0 2 5))))
            (cond
              ((numberp val)
               (setq it (strcat it (chr 9) (itoa code) "=" (dsh-rb-rnum val))))
              ((= (type val) 'STR)
               (if (/= val "")
                 (setq it (strcat it (chr 9) (itoa code) "=" (dsh-rb-text val)))))
            )
          )
        )
      )
    )
    (write-line
      (strcat "DIMSTYLE" (chr 9) (dsh-rb-text styleName) (chr 9)
              (dsh-rb-text (if ed (cdr (assoc 5 ed)) (cdr (assoc 5 sty)))) it)
      *dsh-rb-f*)
    (setq sty (tblnext "DIMSTYLE"))
  )
)

(defun dsh-rb-write-layouts (/ doc layouts lay blk name kind handle space)
  (setq doc *dsh-rb-doc*)
  (setq layouts (vla-get-Layouts doc))
  (vlax-for lay layouts
    (setq name (vla-get-Name lay))
    (if (= name "Model")
      (setq kind "model" space (vla-get-ModelSpace doc) handle (vla-get-Handle space))
      (progn
        (setq blk (vla-get-Block lay))
        (setq kind "layout" space blk handle (vla-get-Handle blk))
      )
    )
    (setq name (dsh-rb-text name) handle (dsh-rb-text handle))
    (dsh-rb-walk space kind name handle)
  )
)

(defun dsh-rb-write-blocks (/ doc blk)
  (setq doc *dsh-rb-doc*)
  (setq blk nil)
  (vlax-for blk (vla-get-Blocks doc)
    (if (/= :vlax-true (vl-catch-all-apply 'vla-get-IsLayout (list blk)))
      (dsh-rb-walk blk "block" (vla-get-Name blk) (dsh-rb-text (vla-get-Handle blk)))
    )
  )
)

(defun dsh-rb-write-all (/ err)
  ;; 1. Model space + every layout's own Block (Model first, layouts in the
  ;;    Layouts collection order).
  (setq err (vl-catch-all-apply 'dsh-rb-write-layouts nil))
  (if (vl-catch-all-error-p err)
    (write-line (strcat "SECTIONERR" (chr 9) "layouts" (chr 9) (dsh-rb-text (vl-catch-all-error-message err))) *dsh-rb-f*)
  )
  ;; 2. Every non-layout block definition.
  (setq err (vl-catch-all-apply 'dsh-rb-write-blocks nil))
  (if (vl-catch-all-error-p err)
    (write-line (strcat "SECTIONERR" (chr 9) "blocks" (chr 9) (dsh-rb-text (vl-catch-all-error-message err))) *dsh-rb-f*)
  )
  ;; 3. Tables.
  (setq err (vl-catch-all-apply 'dsh-rb-write-tables nil))
  (if (vl-catch-all-error-p err)
    (write-line (strcat "SECTIONERR" (chr 9) "tables" (chr 9) (dsh-rb-text (vl-catch-all-error-message err))) *dsh-rb-f*)
  )
  (write-line
    (strcat "SUMMARY" (chr 9) (itoa *dsh-rb-count*) (chr 9) (itoa *dsh-rb-skipped*) (chr 9)
            (if *dsh-rb-truncated* "1" "0") (chr 9) (itoa *dsh-rb-attr-count*))
    *dsh-rb-f*)
)

;; Resolve the requested document by FullName (case-insensitive, slash
;; insensitive) without activating it; an old one-arg caller uses the active doc.
(defun dsh-rb-doc-fullname (doc / v)
  (if doc
    (progn
      (setq v (vl-catch-all-apply 'vla-get-FullName (list doc)))
      (if (vl-catch-all-error-p v) "" (if v v ""))
    )
    ""
  )
)

(defun dsh-rb-find-doc (name / docs doc found target)
  (if (or (null name) (= name ""))
    (vla-get-ActiveDocument (vlax-get-acad-object))
    (progn
      (setq target (strcase name))
      (setq docs (vla-get-Documents (vlax-get-acad-object)))
      (vlax-for doc docs
        (if (null found)
          (if (= (strcase (vl-string-translate "\\" "/" (dsh-rb-doc-fullname doc))) target)
            (setq found doc)
          )
        )
      )
      found
    )
  )
)

(setq *dsh-rb-doc* (dsh-rb-find-doc dsh-rb-docname))
(if (null *dsh-rb-doc*)
  (error (strcat "deliver readback document not found: " dsh-rb-docname))
)
(if (not (numberp dsh-rb-row-limit)) (setq dsh-rb-row-limit 50000))
(setq *dsh-rb-f* (open dsh-rb-out "w"))
(if (not *dsh-rb-f*)
  (error (strcat "cannot open the deliver readback output file for writing: " dsh-rb-out))
)
(setq *dsh-rb-run* (vl-catch-all-apply 'dsh-rb-write-all nil))
(if (= (type *dsh-rb-f*) 'FILE) (close *dsh-rb-f*))
(setq *dsh-rb-f* nil)
(if (vl-catch-all-error-p *dsh-rb-run*)
  (error (vl-catch-all-error-message *dsh-rb-run*))
)
(princ)
