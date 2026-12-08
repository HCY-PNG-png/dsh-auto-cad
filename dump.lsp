;; dsh-auto-cad entity dump for the worker read cache.
;; The worker sets two globals before loading this file:
;;   dsh-layout  layout tab name to scan, e.g. "Model"
;;   dsh-out     absolute output file path (forward slashes)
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
;; ASCII only: AutoCAD reads LISP source as ANSI and the worker keeps embedded
;; code ASCII-only (Chinese text is data and is written as GBK by AutoCAD).

(defun dsh-num (v)
  (if (numberp v) (vl-princ-to-string v) "")
)

(defun dsh-fixed (v digits)
  (if (numberp v) (rtos v 2 digits) "")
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

(defun dsh-lwpts (ed / pts n it)
  (setq pts "" n 0)
  (foreach it ed
    (if (= (car it) 10)
      (progn
        (setq pts (strcat pts (dsh-fixed (car (cdr it)) 9) "," (dsh-fixed (cadr (cdr it)) 9) ","))
        (setq n (1+ n))
      )
    )
  )
  (if (> (strlen pts) 0) (setq pts (substr pts 1 (1- (strlen pts)))))
  (list pts n)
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
           (setq *dsh-ar* (dsh-area *dsh-en*)))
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
)

;; Layout resolution and open/close are deliberately outside the write helper:
;; an unknown layout or an unwritable %TEMP% path must fail before a handle is
;; opened, and every failure after that still closes the handle.
(setq *dsh-doc* (vla-get-ActiveDocument (vlax-get-acad-object)))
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
