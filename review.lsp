;; dsh-auto-cad drawing review dump.
;; The worker sets two globals before loading this file:
;;   dsh-layout  layout tab name to scan, e.g. "Model"
;;   dsh-out     absolute output file path (forward slashes)
;; Every output line is tab separated and parsed by cad-worker.ps1; the review
;; rules themselves live in index.js. ASCII only, because AutoCAD reads LISP
;; source as ANSI and the worker keeps embedded code ASCII-only.
;; Column order (0-based), a contract with cad-worker.ps1 (Op-Review):
;;   0 type 1 handle 2 layer 3 color 4 linetype 5 lineweight 6 x1 7 y1 8 x2
;;   9 y2 10 radius 11 text 12 height 13 closed 14 points 15 block
;;   16 attrsEmpty 17 attrsTotal 18 measurement 19 rotation
;;   20 bbox 21 startAngle 22 endAngle
;; Column 19 (v0.45.1 B6) is APPEND-ONLY: the worker reads it when present and
;; treats a missing/empty value as "rotation unknown" (host: horizontal), so an
;; old worker paired with this file still parses everything before it. It carries
;; the TEXT/MTEXT rotation (DXF 50, degrees) used by the text-vs-line check; other
;; entity rows keep it empty (no such property to report).
;; Columns 20-22 (v0.51.0 C3) are APPEND-ONLY too:
;;   20 TEXT/MTEXT measured bounding box as "xMin,yMin,xMax,yMax" from
;;      vla-GetBoundingBox (WCS millimetres). Empty when the call fails or the
;;      object is empty; the host falls back to its estimate only when unrotated.
;;   21/22 ARC start/end angle in degrees (DXF 50/51 are radians, converted by
;;      dsh-deg), so the host can compute the exact partial-arc box without
;;      guessing the full circle. Other rows keep these cells empty.
;; Native LEADER vertices reuse column 14 (points) as 2D x,y pairs; the host
;; computes the polyline length from them. MULTILEADER is not exported.
;; Append-only: never remove or reorder the columns above (the worker maps them by
;; position); adding another column at the END is the only compatible change.
;; Legacy POLYLINE (2D/3D/mesh) coordinates are normalized to x,y pairs so the
;; host extents math stays 2D; ATTRIB rows are appended after every primary row
;; (type ATTRIB, value in column 11, tag in column 15) and are excluded from the
;; entity list/count by the worker.
;; Real-valued columns are written with rtos in decimal format (no scientific
;; notation, precision comparable to dump.lsp); vl-princ-to-string printed only
;; six significant digits and switched to scientific notation for large
;; coordinates, which silently quantized review/diff results.

(defun dsh-num (v)
  ;; Integer-valued columns (color 62, lineweight 370, layer flags 70) stay in
  ;; vl-princ-to-string form so Convert-ToIntOrNull keeps parsing them.
  (if (numberp v) (vl-princ-to-string v) "")
)

(defun dsh-rnum (v / s)
  ;; Real-valued columns (coordinates, radius, height, measurement, points).
  ;; rtos mode 2 always uses a period and never scientific notation. The comma
  ;; translation is a no-op in AutoCAD but keeps the worker's
  ;; InvariantCulture [double] parse safe if a build ever localizes the
  ;; decimal separator.
  ;; rtos honors DIMZIN (a per-drawing system variable), so the same value can
  ;; print as "12.5", "12.500000000" or ".5" in different drawings. Normalize
  ;; to one canonical decimal form so cad_diff never reports a false change
  ;; because two revisions saved a different DIMZIN.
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

(defun dsh-deg (r)
  ;; DXF group 50 is stored in RADIANS for TEXT/MTEXT (AutoLISP entget returns
  ;; radians); the host-side checks work in degrees, so convert here the same way
  ;; dump.lsp's dsh-deg does (radians -> degrees). The FORMAT differs on purpose:
  ;; review's real-valued columns go through dsh-rnum (up to 9 decimals), dump
  ;; uses 2 fixed decimals; do not compare raw strings across the two dumps.
  ;; (dump.lsp defines its own dsh-deg; each dump/review runs as its own LISP
  ;; program, so the two definitions never share a load.)
  (if (numberp r) (dsh-rnum (* r (/ 180.0 pi))) "")
)

(defun dsh-text-bbox (en / res)
  ;; One failed bounding-box call must never abort the whole review: catch every
  ;; COM conversion error and return an empty cell instead.
  (setq res (vl-catch-all-apply
    '(lambda (/ obj mn mx)
       (setq obj (vlax-ename->vla-object en))
       (setq mn nil mx nil)
       (vla-GetBoundingBox obj 'mn 'mx)
       (if (= (type mn) 'variant) (setq mn (vlax-variant-value mn)))
       (if (= (type mx) 'variant) (setq mx (vlax-variant-value mx)))
       (if (and (= (type mn) 'safearray) (= (type mx) 'safearray))
         (progn
           (setq mn (vlax-safearray->list mn) mx (vlax-safearray->list mx))
           (if (and (listp mn) (listp mx)
                    (>= (length mn) 2) (>= (length mx) 2)
                    (numberp (car mn)) (numberp (cadr mn))
                    (numberp (car mx)) (numberp (cadr mx)))
             (strcat (dsh-rnum (car mn)) "," (dsh-rnum (cadr mn)) ","
                     (dsh-rnum (car mx)) "," (dsh-rnum (cadr mx)))
             ""
           )
         )
         ""
       )
     )
    nil
  ))
  (if (vl-catch-all-error-p res) "" (if (= (type res) 'STR) res ""))
)

(defun dsh-leader-points (ed / p out)
  (setq out "")
  (foreach p ed
    (if (and (= (car p) 10) (listp (cdr p))
             (numberp (car (cdr p))) (numberp (cadr (cdr p))))
      (setq out (strcat out (dsh-rnum (car (cdr p))) "," (dsh-rnum (cadr (cdr p))) ","))
    )
  )
  (if (> (strlen out) 0) (setq out (substr out 1 (1- (strlen out)))))
  out
)

(defun dsh-text (s)
  (cond
    ((null s) "")
    ((= (type s) 'STR)
     (vl-string-translate (chr 9) " "
       (vl-string-translate (chr 10) " "
         (vl-string-translate (chr 13) " " s))))
    ((numberp s) (vl-princ-to-string s))
    (t "")
  )
)

(defun dsh-mtext (ed / s p)
  ;; A long MTEXT is stored as several group code 3 chunks (250 characters each)
  ;; followed by the final group code 1 chunk. Concatenate every group code 3
  ;; chunk in order and append group code 1; reading only (assoc 1) loses the
  ;; head of any text longer than 250 characters.
  (setq s "")
  (foreach p ed
    (if (= (car p) 3)
      (setq s (strcat s (dsh-text (cdr p))))
    )
  )
  (setq p (assoc 1 ed))
  (if p
    (setq s (strcat s (dsh-text (cdr p))))
  )
  s
)

(defun dsh-point (pt)
  (if (listp pt)
    (list (dsh-rnum (car pt)) (dsh-rnum (cadr pt)))
    (list "" ""))
)

;; ssget filter strings are wild-card patterns, so a layout called "A3.1",
;; "FIG#1", "[1]" or "~scratch" would match other layouts (or none) instead of
;; itself. Escape every wild-card character with the reverse quote
;; (Autodesk "About Wild-Card Patterns in Selection Set Filter Lists"); the
;; set also covers -, , and the escape character itself.
(defun dsh-wcm-escape (s)
  (vl-list->string
    (apply 'append
      (mapcar
        '(lambda (c)
           (if (member c '(35 64 46 42 63 126 91 93 45 44 96))
             (list 96 c)
             (list c)
           )
         )
        (vl-string->list s)
      )
    )
  )
)

;; layoutlist returns only paper space layouts, so "Model" is resolved here.
;; A name that is not present must fail instead of silently reviewing an empty
;; layout (the worker reports it as "layout not found: <name>").
(defun dsh-layout-name (name / names layout found)
  (if (= (strcase name) "MODEL")
    "Model"
    (progn
      (setq names (layoutlist) found nil)
      (foreach layout names
        (if (and (null found) (= layout name))
          (setq found layout)
        )
      )
      (if (null found)
        (foreach layout names
          (if (and (null found) (= (strcase layout) (strcase name)))
            (setq found layout)
          )
        )
      )
      found
    )
  )
)

(defun dsh-block-attrs (en)
  ;; Returns (total empty) for an INSERT that owns attributes, else (0 0).
  (setq *dsh-total* 0 *dsh-empty* 0)
  (if (= 1 (cdr (assoc 66 (entget en))))
    (progn
      (setq *dsh-at* (entnext en))
      (while (and *dsh-at* (/= (cdr (assoc 0 (entget *dsh-at*))) "SEQEND"))
        (setq *dsh-ad* (entget *dsh-at*))
        (if (= (cdr (assoc 0 *dsh-ad*)) "ATTRIB")
          (progn
            (setq *dsh-total* (1+ *dsh-total*))
            (if (= (dsh-text (cdr (assoc 1 *dsh-ad*))) "") (setq *dsh-empty* (1+ *dsh-empty*)))
          )
        )
        (setq *dsh-at* (entnext *dsh-at*))
      )
    )
  )
  (list *dsh-total* *dsh-empty*)
)

;; Appends one row per attribute value owned by an INSERT. The row keeps the same
;; 23 columns as a primary entity so the worker can map it by position (columns
;; 19-22 stay empty: attribute rows never take part in the geometry checks); it
;; is written after every primary row and the worker keeps it out of the entity
;; list/count (only text search and the attribute summary read it).
(defun dsh-write-attr-rows (en / ed at ad p)
  (setq ed (entget en))
  (if (and ed (= 1 (cdr (assoc 66 ed))))
    (progn
      (setq at (entnext en))
      (while (and at (setq ad (entget at)) (/= (cdr (assoc 0 ad)) "SEQEND"))
        (if (= (cdr (assoc 0 ad)) "ATTRIB")
          (progn
            (setq p (cdr (assoc 10 ad)))
            (write-line
              (strcat "ATTRIB" (chr 9)
                      (dsh-text (cdr (assoc 5 ad))) (chr 9)
                      (dsh-text (cdr (assoc 8 ad))) (chr 9)
                      (dsh-num (cdr (assoc 62 ad))) (chr 9)
                      (dsh-text (cdr (assoc 6 ad))) (chr 9)
                      (dsh-num (cdr (assoc 370 ad))) (chr 9)
                      (if (listp p) (dsh-rnum (car p)) "") (chr 9)
                      (if (listp p) (dsh-rnum (cadr p)) "") (chr 9)
                      "" (chr 9) "" (chr 9) "" (chr 9)
                      (dsh-text (cdr (assoc 1 ad))) (chr 9)
                      (dsh-rnum (cdr (assoc 40 ad))) (chr 9)
                      "" (chr 9) "" (chr 9)
                      (dsh-text (cdr (assoc 2 ad))) (chr 9)
                      "" (chr 9) "" (chr 9) "" (chr 9) "" (chr 9)
                      "" (chr 9) "" (chr 9) "")
              *dsh-f*)
          )
        )
        (setq at (entnext at))
      )
    )
  )
)

;; Writes the META header, one TSV row per selected entity and the LAYER table.
;; The walk used to live at file scope and the file handle was closed only on
;; the success path, so one LISP error leaked the AutoLISP handle (and left a
;; partial %TEMP% dump). This function is run through vl-catch-all-apply below;
;; the caller always closes the handle and re-raises the first error afterwards.
;; An entity whose entget returns nil (proxy / stale object) is skipped instead
;; of aborting the whole review.
(defun dsh-write-review ()
  (setq *dsh-ss* (ssget "X" (list (cons 410 (dsh-wcm-escape *dsh-canonical-layout*)))))
  (setq *dsh-count* (if *dsh-ss* (sslength *dsh-ss*) 0))
  (write-line (strcat "META" (chr 9) *dsh-canonical-layout* (chr 9) (itoa *dsh-count*)) *dsh-f*)
  (setq *dsh-i* 0)
  (while (< *dsh-i* *dsh-count*)
    (setq *dsh-en* (ssname *dsh-ss* *dsh-i*))
    (if (setq *dsh-ed* (entget *dsh-en*))
      (progn
        (setq *dsh-typ* (cdr (assoc 0 *dsh-ed*)))
        (setq *dsh-hnd* (dsh-text (cdr (assoc 5 *dsh-ed*))))
        (setq *dsh-lyr* (dsh-text (cdr (assoc 8 *dsh-ed*))))
        (setq *dsh-col* (dsh-num (cdr (assoc 62 *dsh-ed*))))
        (setq *dsh-lty* (dsh-text (cdr (assoc 6 *dsh-ed*))))
        (setq *dsh-lwt* (dsh-num (cdr (assoc 370 *dsh-ed*))))
        (setq *dsh-x1* "" *dsh-y1* "" *dsh-x2* "" *dsh-y2* "" *dsh-rad* "")
        (setq *dsh-txt* "" *dsh-hgt* "" *dsh-cls* "" *dsh-pts* "")
        (setq *dsh-blk* "" *dsh-aem* "" *dsh-att* "" *dsh-mes* "")
        (setq *dsh-rot* "" *dsh-bbox* "" *dsh-sa* "" *dsh-ea* "")
        (cond
          ((= *dsh-typ* "LINE")
           (setq *dsh-p* (dsh-point (cdr (assoc 10 *dsh-ed*))))
           (setq *dsh-x1* (car *dsh-p*) *dsh-y1* (cadr *dsh-p*))
           (setq *dsh-p* (dsh-point (cdr (assoc 11 *dsh-ed*))))
           (setq *dsh-x2* (car *dsh-p*) *dsh-y2* (cadr *dsh-p*)))
          ((= *dsh-typ* "CIRCLE")
           (setq *dsh-p* (dsh-point (cdr (assoc 10 *dsh-ed*))))
           (setq *dsh-x1* (car *dsh-p*) *dsh-y1* (cadr *dsh-p*))
           (setq *dsh-rad* (dsh-rnum (cdr (assoc 40 *dsh-ed*)))))
          ((= *dsh-typ* "ARC")
           (setq *dsh-p* (dsh-point (cdr (assoc 10 *dsh-ed*))))
           (setq *dsh-x1* (car *dsh-p*) *dsh-y1* (cadr *dsh-p*))
           (setq *dsh-rad* (dsh-rnum (cdr (assoc 40 *dsh-ed*))))
           (setq *dsh-sa* (dsh-deg (cdr (assoc 50 *dsh-ed*))))
           (setq *dsh-ea* (dsh-deg (cdr (assoc 51 *dsh-ed*)))))
          ((= *dsh-typ* "LEADER")
           (setq *dsh-pts* (dsh-leader-points *dsh-ed*)))
          ((wcmatch *dsh-typ* "*POLYLINE")
           ;; Legacy POLYLINE keeps DXF type "POLYLINE" for 2D, 3D and mesh
           ;; variants; the DXF 70 flag says how many numbers describe a vertex
           ;; (2 for a plain 2D polyline, 3 for a 3D polyline or a mesh). Only
           ;; x,y pairs are emitted so the host extents math stays 2D, and
           ;; NumberOfVertices bounds the walk for meshes whose coordinate array
           ;; also carries face records.
           (setq *dsh-obj* (vlax-ename->vla-object *dsh-en*))
           (setq *dsh-flags* (cond ((cdr (assoc 70 *dsh-ed*))) (t 0)))
           (setq *dsh-dims* (if (or (/= 0 (logand *dsh-flags* 8)) (/= 0 (logand *dsh-flags* 16)) (/= 0 (logand *dsh-flags* 64))) 3 2))
           (setq *dsh-co* (vl-catch-all-apply 'vla-get-coordinates (list *dsh-obj*)))
           (if (not (vl-catch-all-error-p *dsh-co*))
             (progn
               (if (= (type *dsh-co*) 'variant) (setq *dsh-co* (vlax-variant-value *dsh-co*)))
               (if (= (type *dsh-co*) 'safearray) (setq *dsh-co* (vlax-safearray->list *dsh-co*)))
               (setq *dsh-nv* (vl-catch-all-apply 'vla-get-NumberOfVertices (list *dsh-obj*)))
               (if (or (vl-catch-all-error-p *dsh-nv*) (null *dsh-nv*))
                 (setq *dsh-nv* (fix (/ (length *dsh-co*) *dsh-dims*)))
               )
               (setq *dsh-pts* "" *dsh-i2* 0)
               (while (and (< *dsh-i2* *dsh-nv*) (< (1+ (* *dsh-i2* *dsh-dims*)) (length *dsh-co*)))
                 (setq *dsh-pts* (strcat *dsh-pts*
                   (dsh-rnum (nth (* *dsh-i2* *dsh-dims*) *dsh-co*)) ","
                   (dsh-rnum (nth (1+ (* *dsh-i2* *dsh-dims*)) *dsh-co*)) ","))
                 (setq *dsh-i2* (1+ *dsh-i2*))
               )
               (if (> (strlen *dsh-pts*) 0)
                 (setq *dsh-pts* (substr *dsh-pts* 1 (1- (strlen *dsh-pts*))))
               )
               (if (>= (length *dsh-co*) 2)
                 (progn
                   (setq *dsh-x1* (dsh-rnum (car *dsh-co*)))
                   (setq *dsh-y1* (dsh-rnum (cadr *dsh-co*))))
               )
             )
           )
           (setq *dsh-cls*
             (if (vl-catch-all-error-p (vl-catch-all-apply 'vla-get-closed (list *dsh-obj*)))
               ""
               (if (= (vla-get-closed *dsh-obj*) :vlax-true) "1" "0"))))
          ((= *dsh-typ* "TEXT")
           (setq *dsh-txt* (dsh-text (cdr (assoc 1 *dsh-ed*))))
           (setq *dsh-hgt* (dsh-rnum (cdr (assoc 40 *dsh-ed*))))
           (setq *dsh-rot* (dsh-deg (cdr (assoc 50 *dsh-ed*))))
           (setq *dsh-bbox* (dsh-text-bbox *dsh-en*))
           (setq *dsh-p* (dsh-point (cdr (assoc 10 *dsh-ed*))))
           (setq *dsh-x1* (car *dsh-p*) *dsh-y1* (cadr *dsh-p*)))
          ((= *dsh-typ* "MTEXT")
           (setq *dsh-txt* (dsh-mtext *dsh-ed*))
           (setq *dsh-hgt* (dsh-rnum (cdr (assoc 40 *dsh-ed*))))
           (setq *dsh-rot* (dsh-deg (cdr (assoc 50 *dsh-ed*))))
           (setq *dsh-bbox* (dsh-text-bbox *dsh-en*))
           (setq *dsh-p* (dsh-point (cdr (assoc 10 *dsh-ed*))))
           (setq *dsh-x1* (car *dsh-p*) *dsh-y1* (cadr *dsh-p*)))
          ((= *dsh-typ* "INSERT")
           (setq *dsh-blk* (dsh-text (cdr (assoc 2 *dsh-ed*))))
           (setq *dsh-p* (dsh-point (cdr (assoc 10 *dsh-ed*))))
           (setq *dsh-x1* (car *dsh-p*) *dsh-y1* (cadr *dsh-p*))
           (setq *dsh-ab* (dsh-block-attrs *dsh-en*))
           (setq *dsh-att* (itoa (car *dsh-ab*)) *dsh-aem* (itoa (cadr *dsh-ab*))))
          ((= *dsh-typ* "DIMENSION")
           (setq *dsh-mes* (dsh-rnum (cdr (assoc 42 *dsh-ed*)))))
          ((= *dsh-typ* "POINT")
           (setq *dsh-p* (dsh-point (cdr (assoc 10 *dsh-ed*))))
           (setq *dsh-x1* (car *dsh-p*) *dsh-y1* (cadr *dsh-p*)))
        )
        (write-line
          (strcat *dsh-typ* (chr 9) *dsh-hnd* (chr 9) *dsh-lyr* (chr 9)
                  *dsh-col* (chr 9) *dsh-lty* (chr 9) *dsh-lwt* (chr 9)
                  *dsh-x1* (chr 9) *dsh-y1* (chr 9) *dsh-x2* (chr 9) *dsh-y2* (chr 9)
                  *dsh-rad* (chr 9) *dsh-txt* (chr 9) *dsh-hgt* (chr 9)
                  *dsh-cls* (chr 9) *dsh-pts* (chr 9) *dsh-blk* (chr 9)
                   *dsh-aem* (chr 9) *dsh-att* (chr 9) *dsh-mes* (chr 9)
                   *dsh-rot* (chr 9) *dsh-bbox* (chr 9) *dsh-sa* (chr 9)
                   *dsh-ea*)
          *dsh-f*)
      )
    )
    (setq *dsh-i* (1+ *dsh-i*))
  )
  ;; Attribute values (INSERT sub-entities) are appended after every primary row;
  ;; the worker keeps them out of the entity list/count and only reads them for
  ;; text search and the attribute summary.
  (setq *dsh-i* 0)
  (while (< *dsh-i* *dsh-count*)
    (setq *dsh-en* (ssname *dsh-ss* *dsh-i*))
    (if (setq *dsh-ed* (entget *dsh-en*))
      (if (= (cdr (assoc 0 *dsh-ed*)) "INSERT")
        (dsh-write-attr-rows *dsh-en*)
      )
    )
    (setq *dsh-i* (1+ *dsh-i*))
  )
  (setq *dsh-lay* (tblnext "LAYER" T))
  (while *dsh-lay*
    (write-line
      (strcat "LAYER" (chr 9) (dsh-text (cdr (assoc 2 *dsh-lay*))) (chr 9)
              (dsh-num (cdr (assoc 62 *dsh-lay*))) (chr 9)
              (dsh-text (cdr (assoc 6 *dsh-lay*))) (chr 9)
              (dsh-num (cdr (assoc 370 *dsh-lay*))) (chr 9)
              (dsh-num (cdr (assoc 70 *dsh-lay*))))
      *dsh-f*)
    (setq *dsh-lay* (tblnext "LAYER"))
  )
)

;; Resolve the layout and open the dump file before running the walk: a missing
;; layout or an unwritable %TEMP% path must fail with a readable message and
;; without leaving a handle open (the worker turns the error into
;; "layout not found: <name>" / a LISP error, never into a fake empty review).
(if (not (= (type dsh-layout) 'STR))
  (error "layout name must be a string")
)

;; The worker passes the drawing FullName it resolved through COM
;; (`dsh-docname`, forward slashes). ssget can only see the active document, so
;; verify it still matches before analysing: a user switching drawings mid-call
;; would otherwise make cad_inspect/cad_diff silently analyse the wrong drawing
;; (dump.lsp resolves the document explicitly; review cannot). An empty value
;; (unsaved drawing / old worker) skips the check.
(defun dsh-active-fullname (/ doc value)
  (setq doc (vla-get-ActiveDocument (vlax-get-acad-object)))
  (setq value (vl-catch-all-apply 'vla-get-FullName (list doc)))
  (if (or (vl-catch-all-error-p value) (null value)) "" value)
)
(if (and dsh-docname (/= dsh-docname ""))
  (progn
    (setq *dsh-wanted* (strcase dsh-docname))
    (setq *dsh-active* (strcase (vl-string-translate "\\" "/" (dsh-active-fullname))))
    (if (/= *dsh-wanted* *dsh-active*)
      (error (strcat "review document changed: the active drawing is " (dsh-active-fullname) ", not " dsh-docname "; switch back to it and retry"))
    )
  )
)

(setq *dsh-canonical-layout* (dsh-layout-name dsh-layout))
(if (null *dsh-canonical-layout*)
  (error (strcat "layout not found: " dsh-layout))
)
(setq *dsh-f* (open dsh-out "w"))
(if (not *dsh-f*)
  (error (strcat "cannot open the review dump file for writing: " dsh-out))
)
(setq *dsh-run* (vl-catch-all-apply 'dsh-write-review nil))
(if (= (type *dsh-f*) 'FILE) (close *dsh-f*))
(setq *dsh-f* nil)
(if (vl-catch-all-error-p *dsh-run*)
  (error (vl-catch-all-error-message *dsh-run*))
)
(princ)
