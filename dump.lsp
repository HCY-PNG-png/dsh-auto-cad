;; dsh-auto-cad entity dump for the worker read cache.
;; The worker sets three globals before loading this file:
;;   dsh-layout   layout tab name to scan, e.g. "Model"
;;   dsh-out      absolute output file path (forward slashes)
;;   dsh-docname  FullName of the drawing to read (forward slashes). When it is
;;                empty the active document is used (old worker compatibility).
;; Entities are walked with vlax-for over the space collection (ModelSpace or the
;; layout's Block), so the row order and index match the COM Item(i) order the
;; tools used before. Every output line is tab separated and parsed by
;; cad-worker.ps1. The fields mirror Describe-Entity (query entities) plus the
;; extra columns needed by query text/count, edit filter, layer move and dim list.
;; Column order (0-based):
;;   0 type 1 handle 2 layer 3 color 4 linetype 5 lineweight 6 x1 7 y1 8 z1
;;   9 x2 10 y2 11 z2 12 radius 13 startAngle 14 endAngle 15 text 16 height
;;   17 rotation 18 closed 19 vertexCount 20 area 21 points 22 blockName
;;   23 dimKind 24 measurement 25 dimStyle 26 flags
;; The column count/order is a contract with cad-worker.ps1
;; (Convert-DumpRowToEntity); do not add, remove or reorder columns here.
;; Two row kinds are appended AFTER every primary entity row, so an entity that
;; is not an attribute keeps its original row index:
;;   - POLYLINE (old-style 2D/3D polyline): type POLYLINE, points are x,y pairs
;;     for a 2D polyline and x,y,z triples for a 3D polyline / mesh.
;;   - ATTRIB (an attribute value owned by an INSERT): type ATTRIB, the value is
;;     in column 15, column 22 carries the attribute tag, columns 9-14 and 18-21
;;     are empty. The worker marks these rows and only uses them for text
;;     search, so entity lists/counts stay unchanged.
;; ASCII only: AutoCAD reads LISP source as ANSI and the worker keeps embedded
;; code ASCII-only (Chinese text is data and is written as GBK by AutoCAD).

(defun dsh-num (v)
  (if (numberp v) (vl-princ-to-string v) "")
)

(defun dsh-fixed (v digits)
  (if (numberp v) (rtos v 2 digits) "")
)

;; Concatenate a list of strings. AutoLISP functions accept at most 255
;; arguments, so (apply 'strcat parts) is only valid for short lists while a
;; polyline can have thousands of vertices. The list is therefore merged
;; pairwise (O(N log N) total copying) instead of appending to one growing
;; string inside the vertex loop (that was O(N^2) per polyline).
(defun dsh-join (parts / out)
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

(defun dsh-deg (r)
  (if (numberp r) (dsh-fixed (* r (/ 180.0 pi)) 2) "")
)

(defun dsh-ptx (pt)
  (if (listp pt) (dsh-fixed (car pt) 9) "")
)

(defun dsh-pty (pt)
  (if (listp pt) (dsh-fixed (cadr pt) 9) "")
)

(defun dsh-ptz (pt)
  (if (and (listp pt) (caddr pt)) (dsh-fixed (caddr pt) 9) "0")
)

(defun dsh-area (en)
  (setq *dsh-o* (vl-catch-all-apply 'vla-get-Area (list (vlax-ename->vla-object en))))
  (if (vl-catch-all-error-p *dsh-o*) "" (dsh-fixed *dsh-o* 9))
)

;; Vertices of a lightweight polyline as (x . y) pairs, collected in one pass
;; over the entget list.
(defun dsh-lw-points (ed / pts)
  (setq pts nil)
  (foreach it ed
    (if (= (car it) 10)
      (setq pts (cons (cons (car (cdr it)) (cadr (cdr it))) pts))
    )
  )
  (reverse pts)
)

;; Shoelace area of 2D vertices given as (x . y) pairs. Open polylines are
;; measured as if a straight line connected the endpoints (the documented
;; behaviour of the Area property for open objects) and the result is the
;; absolute area, so clockwise and counterclockwise outlines agree.
(defun dsh-shoelace (pts / sum p q head)
  (setq sum 0.0 head (car pts) p head)
  (foreach q (cdr pts)
    (setq sum (+ sum (- (* (car p) (cdr q)) (* (car q) (cdr p)))))
    (setq p q)
  )
  (if (and head p)
    (setq sum (+ sum (- (* (car p) (cdr head)) (* (car head) (cdr p)))))
  )
  (abs (* 0.5 sum))
)

;; Area of a lightweight polyline without a per-entity ActiveX round-trip: the
;; dump used to call vla-get-Area (one COM call plus a VLA object per polyline),
;; which dominated polyline-heavy drawings. A polyline with a bulge (DXF 42, an
;; arc segment) still uses vla-get-Area because the exact circular-segment area
;; is not part of the vertex formula; such polylines are rare, while plot
;; boundaries / GIS polylines usually have none.
(defun dsh-lw-area (en ed)
  (if (assoc 42 ed)
    (dsh-area en)
    (dsh-fixed (dsh-shoelace (dsh-lw-points ed)) 9)
  )
)

;; The worker passes the drawing FullName it already resolved through COM. Reading
;; that document instead of the active one keeps the dump cache aligned with the
;; drawing the caller asked for even when the user switches drawings mid-call.
;; The comparison is case-insensitive and treats "\" and "/" as the same
;; separator, because LISP prints FullName with backslashes while the prelude
;; hands over forward slashes so no escape sequences appear in the source.
(defun dsh-doc-fullname (doc)
  (if doc
    (progn
      (setq *dsh-dn* (vl-catch-all-apply 'vla-get-FullName (list doc)))
      (if (vl-catch-all-error-p *dsh-dn*) "" (if *dsh-dn* *dsh-dn* ""))
    )
    ""
  )
)

(defun dsh-find-document (name / docs doc found target)
  (if (or (null name) (= name ""))
    (vla-get-ActiveDocument (vlax-get-acad-object))
    (progn
      (setq target (strcase name))
      (setq docs (vla-get-Documents (vlax-get-acad-object)))
      (vlax-for doc docs
        (if (null found)
          (if (= (strcase (vl-string-translate "\\" "/" (dsh-doc-fullname doc))) target)
            (setq found doc)
          )
        )
      )
      (if (null found)
        (vlax-for doc docs
          (if (null found)
            (progn
              (setq *dsh-dn* (vl-catch-all-apply 'vla-get-Name (list doc)))
              (if (and (not (vl-catch-all-error-p *dsh-dn*)) *dsh-dn*
                       (= (strcase *dsh-dn*) target))
                (setq found doc)
              )
            )
          )
        )
      )
      found
    )
  )
)

;; Old-style POLYLINE objects (2D, 3D and meshes) report their vertices through
;; vla-get-Coordinates: pairs for a 2D polyline and triples for a 3D polyline or
;; a polygon/polyface mesh. NumberOfVertices bounds the walk so a polyface mesh
;; (whose coordinate array also carries face records) still reports only vertices.
(defun dsh-poly-dims (flags)
  (if (or (/= 0 (logand flags 8)) (/= 0 (logand flags 16)) (/= 0 (logand flags 64))) 3 2)
)

(defun dsh-poly-coords (en)
  (setq *dsh-po* (vl-catch-all-apply 'vla-get-coordinates (list (vlax-ename->vla-object en))))
  (cond
    ((vl-catch-all-error-p *dsh-po*) nil)
    ((= (type *dsh-po*) 'variant) (vlax-variant-value *dsh-po*))
    (t *dsh-po*)
  )
)

(defun dsh-poly-coords-list (en / co)
  (setq co (dsh-poly-coords en))
  (if (= (type co) 'safearray) (setq co (vlax-safearray->list co)))
  (if (= (type co) 'list) co nil)
)

(defun dsh-poly-nv (en fallback / nv)
  (setq nv (vl-catch-all-apply 'vla-get-NumberOfVertices (list (vlax-ename->vla-object en))))
  (if (or (vl-catch-all-error-p nv) (null nv)) fallback nv)
)

;; Returns (text vertexCount coordinates dimensionCount). The vertex text is
;; collected in a list and joined once (dsh-join), and the coordinate list is
;; walked with cdr instead of (nth ...): both were quadratic per polyline.
;; AutoCAD reports the Coordinates of a legacy POLYLINE as x,y,z triples per
;; vertex even for a plain 2D polyline, so the stride is derived from the array
;; length and the vertex count; the DXF 70 flags only decide how many components
;; are written out (2 for 2D, 3 for 3D/mesh).
(defun dsh-poly-drop (lst n)
  (while (and lst (> n 0))
    (setq lst (cdr lst) n (1- n))
  )
  lst
)

(defun dsh-polypts (en flags / co dims nv per i rest parts text)
  (setq text "" nv 0 dims (dsh-poly-dims flags))
  (setq co (dsh-poly-coords-list en))
  (if co
    (progn
      (setq nv (dsh-poly-nv en 0))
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
          (setq parts (cons (strcat (dsh-fixed (car rest) 9) ","
                                    (dsh-fixed (cadr rest) 9) ","
                                    (dsh-fixed (if (>= (length rest) 3) (caddr rest) 0.0) 9) ",") parts))
          (setq parts (cons (strcat (dsh-fixed (car rest) 9) ","
                                    (dsh-fixed (cadr rest) 9) ",") parts))
        )
        (setq rest (dsh-poly-drop rest per))
        (setq i (1+ i))
      )
      (setq text (dsh-join (reverse parts)))
      (if (> (strlen text) 0) (setq text (substr text 1 (1- (strlen text)))))
    )
  )
  (list text nv co dims)
)

;; Appends one ATTRIB row for every attribute value owned by an INSERT. Attributes
;; are sub-entities (entnext chain until SEQEND), so they are not part of the
;; space collection; walking them here makes cad_query what=text find the title
;; block / parts-list values that only exist as attribute text.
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
                      (dsh-ptx p) (chr 9) (dsh-pty p) (chr 9) (dsh-ptz p) (chr 9)
                      "" (chr 9) "" (chr 9) "" (chr 9)
                      "" (chr 9) "" (chr 9) "" (chr 9)
                      (dsh-text (cdr (assoc 1 ad))) (chr 9)
                      (dsh-fixed (cdr (assoc 40 ad)) 9) (chr 9)
                      (dsh-deg (cond ((cdr (assoc 50 ad))) (t 0))) (chr 9)
                      "" (chr 9) "" (chr 9) "" (chr 9)
                      "" (chr 9)
                      (dsh-text (cdr (assoc 2 ad))) (chr 9)
                      "" (chr 9) "" (chr 9) "" (chr 9)
                      (dsh-num (cdr (assoc 70 ad))))
              *dsh-f*)
          )
        )
        (setq at (entnext at))
      )
    )
  )
)

(defun dsh-lwpts (ed / parts pts)
  ;; mapcar collects one string per vertex and dsh-join concatenates once; the
  ;; old loop appended with (strcat pts ...), copying the accumulated string for
  ;; every vertex (O(N^2) for a polyline with N vertices).
  (setq parts
    (mapcar
      '(lambda (it) (strcat (dsh-fixed (car (cdr it)) 9) "," (dsh-fixed (cadr (cdr it)) 9) ","))
      (vl-remove-if '(lambda (it) (/= (car it) 10)) ed)
    )
  )
  (setq pts (dsh-join parts))
  (if (> (strlen pts) 0) (setq pts (substr pts 1 (1- (strlen pts)))))
  (list pts (length parts))
)

;; Writes the META header plus one TSV row per entity. The walk used to live at
;; file scope and the file handle was closed only on the success path, so one
;; LISP error leaked the AutoLISP handle (and left a partial %TEMP% dump). This
;; function is run through vl-catch-all-apply below; the caller always closes
;; the handle and re-raises the first error afterwards.
;; An entity whose entget returns nil (proxy / stale object) is skipped instead
;; of aborting the whole dump.
(defun dsh-write-dump ()
  (setq *dsh-count* (vla-get-Count *dsh-space*))
  (write-line (strcat "META" (chr 9) dsh-layout (chr 9) (itoa *dsh-count*)) *dsh-f*)
  (vlax-for *dsh-obj* *dsh-space*
    (setq *dsh-en* (vlax-vla-object->ename *dsh-obj*))
    (if (setq *dsh-ed* (entget *dsh-en*))
      (progn
        (setq *dsh-typ* (cdr (assoc 0 *dsh-ed*)))
        (setq *dsh-hnd* (dsh-text (cdr (assoc 5 *dsh-ed*))))
        (setq *dsh-lyr* (dsh-text (cdr (assoc 8 *dsh-ed*))))
        (setq *dsh-col* (dsh-num (cdr (assoc 62 *dsh-ed*))))
        (setq *dsh-lty* (dsh-text (cdr (assoc 6 *dsh-ed*))))
        (setq *dsh-lwt* (dsh-num (cdr (assoc 370 *dsh-ed*))))
        (setq *dsh-x1* "" *dsh-y1* "" *dsh-z1* "" *dsh-x2* "" *dsh-y2* "" *dsh-z2* "")
        (setq *dsh-rad* "" *dsh-sa* "" *dsh-ea* "")
        (setq *dsh-txt* "" *dsh-hgt* "" *dsh-rot* "")
        (setq *dsh-cls* "" *dsh-vtx* "" *dsh-ar* "" *dsh-pts* "")
        (setq *dsh-blk* "" *dsh-dk* "" *dsh-mes* "" *dsh-sty* "")
        (setq *dsh-pco* nil *dsh-pl-flags* 0)
        (setq *dsh-flg* (dsh-num (cdr (assoc 70 *dsh-ed*))))
        (cond
          ((= *dsh-typ* "LINE")
           (setq *dsh-p* (cdr (assoc 10 *dsh-ed*)))
           (setq *dsh-x1* (dsh-ptx *dsh-p*) *dsh-y1* (dsh-pty *dsh-p*) *dsh-z1* (dsh-ptz *dsh-p*))
           (setq *dsh-p* (cdr (assoc 11 *dsh-ed*)))
           (setq *dsh-x2* (dsh-ptx *dsh-p*) *dsh-y2* (dsh-pty *dsh-p*) *dsh-z2* (dsh-ptz *dsh-p*)))
          ((= *dsh-typ* "CIRCLE")
           (setq *dsh-p* (cdr (assoc 10 *dsh-ed*)))
           (setq *dsh-x1* (dsh-ptx *dsh-p*) *dsh-y1* (dsh-pty *dsh-p*) *dsh-z1* (dsh-ptz *dsh-p*))
           (setq *dsh-rad* (dsh-fixed (cdr (assoc 40 *dsh-ed*)) 9)))
          ((= *dsh-typ* "ARC")
           (setq *dsh-p* (cdr (assoc 10 *dsh-ed*)))
           (setq *dsh-x1* (dsh-ptx *dsh-p*) *dsh-y1* (dsh-pty *dsh-p*) *dsh-z1* (dsh-ptz *dsh-p*))
           (setq *dsh-rad* (dsh-fixed (cdr (assoc 40 *dsh-ed*)) 9))
           (setq *dsh-sa* (dsh-deg (cdr (assoc 50 *dsh-ed*))))
           (setq *dsh-ea* (dsh-deg (cdr (assoc 51 *dsh-ed*)))))
          ((= *dsh-typ* "LWPOLYLINE")
           (setq *dsh-lw* (dsh-lwpts *dsh-ed*))
           (setq *dsh-pts* (car *dsh-lw*) *dsh-vtx* (itoa (cadr *dsh-lw*)))
           (setq *dsh-cls* (if (= 1 (logand 1 (cond ((cdr (assoc 70 *dsh-ed*))) (t 0)))) "1" "0"))
           (setq *dsh-ar* (dsh-lw-area *dsh-en* *dsh-ed*)))
          ((= *dsh-typ* "POLYLINE")
           ;; Old-style 2D/3D polyline and polygon/polyface mesh: the DXF type is
           ;; always POLYLINE, the DXF 70 flag decides how many numbers per vertex.
           (setq *dsh-pl-flags* (cond ((cdr (assoc 70 *dsh-ed*))) (t 0)))
           (setq *dsh-pl* (dsh-polypts *dsh-en* *dsh-pl-flags*))
           (setq *dsh-pts* (car *dsh-pl*) *dsh-vtx* (itoa (cadr *dsh-pl*)) *dsh-pco* (caddr *dsh-pl*))
           (setq *dsh-cls* (if (= 1 (logand 1 *dsh-pl-flags*)) "1" "0"))
           (setq *dsh-ar* (dsh-area *dsh-en*))
           (if (and *dsh-pco* (>= (length *dsh-pco*) 2))
             (setq *dsh-x1* (dsh-fixed (car *dsh-pco*) 9)
                   *dsh-y1* (dsh-fixed (cadr *dsh-pco*) 9)
                   *dsh-z1* (if (>= (length *dsh-pco*) 3) (dsh-fixed (caddr *dsh-pco*) 9) "0"))))
          ((= *dsh-typ* "TEXT")
           (setq *dsh-txt* (dsh-text (cdr (assoc 1 *dsh-ed*))))
           (setq *dsh-hgt* (dsh-fixed (cdr (assoc 40 *dsh-ed*)) 9))
           (setq *dsh-rot* (dsh-deg (cond ((cdr (assoc 50 *dsh-ed*))) (t 0))))
           (setq *dsh-p* (cdr (assoc 10 *dsh-ed*)))
           (setq *dsh-x1* (dsh-ptx *dsh-p*) *dsh-y1* (dsh-pty *dsh-p*) *dsh-z1* (dsh-ptz *dsh-p*)))
          ((= *dsh-typ* "MTEXT")
           (setq *dsh-txt* (dsh-mtext *dsh-ed*))
           (setq *dsh-hgt* (dsh-fixed (cdr (assoc 40 *dsh-ed*)) 9))
           (setq *dsh-p* (cdr (assoc 10 *dsh-ed*)))
           (setq *dsh-x1* (dsh-ptx *dsh-p*) *dsh-y1* (dsh-pty *dsh-p*) *dsh-z1* (dsh-ptz *dsh-p*)))
          ((= *dsh-typ* "ATTDEF")
           (setq *dsh-txt* (dsh-text (cdr (assoc 1 *dsh-ed*))))
           (setq *dsh-hgt* (dsh-fixed (cdr (assoc 40 *dsh-ed*)) 9))
           (setq *dsh-p* (cdr (assoc 10 *dsh-ed*)))
           (setq *dsh-x1* (dsh-ptx *dsh-p*) *dsh-y1* (dsh-pty *dsh-p*) *dsh-z1* (dsh-ptz *dsh-p*)))
          ((= *dsh-typ* "POINT")
           (setq *dsh-p* (cdr (assoc 10 *dsh-ed*)))
           (setq *dsh-x1* (dsh-ptx *dsh-p*) *dsh-y1* (dsh-pty *dsh-p*) *dsh-z1* (dsh-ptz *dsh-p*)))
          ((= *dsh-typ* "INSERT")
           (setq *dsh-blk* (dsh-text (cdr (assoc 2 *dsh-ed*))))
           (setq *dsh-p* (cdr (assoc 10 *dsh-ed*)))
           (setq *dsh-x1* (dsh-ptx *dsh-p*) *dsh-y1* (dsh-pty *dsh-p*) *dsh-z1* (dsh-ptz *dsh-p*)))
          ((= *dsh-typ* "DIMENSION")
           (setq *dsh-mes* (dsh-fixed (cdr (assoc 42 *dsh-ed*)) 9))
           (setq *dsh-txt* (dsh-text (cdr (assoc 1 *dsh-ed*))))
           (setq *dsh-sty* (dsh-text (cdr (assoc 3 *dsh-ed*))))
           (setq *dsh-dk* (itoa (logand 7 (cond ((cdr (assoc 70 *dsh-ed*))) (t 0))))))
        )
        (write-line
          (strcat *dsh-typ* (chr 9) *dsh-hnd* (chr 9) *dsh-lyr* (chr 9)
                  *dsh-col* (chr 9) *dsh-lty* (chr 9) *dsh-lwt* (chr 9)
                  *dsh-x1* (chr 9) *dsh-y1* (chr 9) *dsh-z1* (chr 9)
                  *dsh-x2* (chr 9) *dsh-y2* (chr 9) *dsh-z2* (chr 9)
                  *dsh-rad* (chr 9) *dsh-sa* (chr 9) *dsh-ea* (chr 9)
                  *dsh-txt* (chr 9) *dsh-hgt* (chr 9) *dsh-rot* (chr 9)
                  *dsh-cls* (chr 9) *dsh-vtx* (chr 9) *dsh-ar* (chr 9) *dsh-pts* (chr 9)
                  *dsh-blk* (chr 9) *dsh-dk* (chr 9) *dsh-mes* (chr 9) *dsh-sty* (chr 9)
                  *dsh-flg*)
          *dsh-f*)
      )
    )
  )
  ;; Attribute values live in the INSERT sub-entity chain and are appended after
  ;; every primary row, so an entity that is not an attribute keeps its index.
  (vlax-for *dsh-obj* *dsh-space*
    (setq *dsh-en* (vlax-vla-object->ename *dsh-obj*))
    (if (setq *dsh-ed* (entget *dsh-en*))
      (if (= (cdr (assoc 0 *dsh-ed*)) "INSERT")
        (dsh-write-attr-rows *dsh-en*)
      )
    )
  )
)

;; Layout resolution and open/close are deliberately outside the write helper:
;; an unknown layout or an unwritable %TEMP% path must fail before a handle is
;; opened, and every failure after that still closes the handle.
(setq *dsh-doc* (dsh-find-document dsh-docname))
(if (null *dsh-doc*)
  (error (strcat "document not found: " dsh-docname))
)
(if (= dsh-layout "Model")
  (setq *dsh-space* (vla-get-ModelSpace *dsh-doc*))
  (setq *dsh-space* (vla-get-Block (vla-item (vla-get-Layouts *dsh-doc*) dsh-layout)))
)
(setq *dsh-f* (open dsh-out "w"))
(if (not *dsh-f*)
  (error (strcat "cannot open the entity dump file for writing: " dsh-out))
)
(setq *dsh-run* (vl-catch-all-apply 'dsh-write-dump nil))
(if (= (type *dsh-f*) 'FILE) (close *dsh-f*))
(setq *dsh-f* nil)
(if (vl-catch-all-error-p *dsh-run*)
  (error (vl-catch-all-error-message *dsh-run*))
)
(princ)
