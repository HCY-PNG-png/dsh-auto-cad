;;; dsh-primitives.lsp -- v0.52.0 native primitive wrappers for dsh-auto-cad.
;;; ASCII-only AutoLISP, loadable with (load "<...>/lisp/lib/dsh-primitives.lsp").
;;; All four functions create native AutoCAD entities through ActiveX. Coordinates
;;; are 2D WCS points (x y) in drawing units (mm in a metric drawing).
;;;
;;; Function contracts:
;;;
;;;   (dsh:solid points)
;;;     points : list of exactly four 2D points ((x1 y1) (x2 y2) (x3 y3) (x4 y4))
;;;              in boundary order.
;;;     Creates a native SOLID in the active space (4 corners; boundary order is
;;;     restored through the AddSolid Point3/Point4 convention).
;;;     Returns the new SOLID ename, or nil on failure (draws nothing on bad input).
;;;
;;;   (dsh:donut center innerDiameter outerDiameter)
;;;     center : 2D point (x y).
;;;     innerDiameter, outerDiameter : finite numbers, 0 < innerDiameter < outerDiameter.
;;;     Creates the native DONUT result: a closed two-vertex LWPOLYLINE with bulge
;;;     1.0 at both vertices, constant width = outerRadius-innerRadius and centre-line
;;;     radius = (outerRadius+innerRadius)/2 (centre at the given point).
;;;     Returns the new LWPOLYLINE ename, or nil on failure.
;;;
;;;   (dsh:leader points [text])
;;;     points : list of at least two 2D points (x y), the leader path in order.
;;;     text   : optional string annotation. When non-nil a native MTEXT is created
;;;              at the last point and associated with the native LEADER
;;;              (vla-get-Annotation / DXF 340). When nil the LEADER has no annotation.
;;;     The stored LEADER vertices are always exactly the requested points.
;;;     Returns the new LEADER ename, or nil on failure.
;;;
;;;   (dsh:hatch handles pattern scale [angle] [layer] [color] [solid] [layout])
;;;     handles : one handle string, or a list whose items are handle strings,
;;;               enames or VLA objects. Every handle must name a closed polyline,
;;;               circle, ellipse, spline or region. At least one handle is required.
;;;     pattern : hatch pattern name (e.g. "ANSI31"); ignored when solid is non-nil.
;;;     scale   : positive pattern scale.
;;;     angle   : pattern angle in DEGREES; pass nil or 0.0 for the default.
;;;     layer   : layer name string; pass nil for "HATCH" (created when missing).
;;;     color   : ACI integer 0..256; pass nil for ByLayer/default.
;;;     solid   : non-nil for a SOLID fill; pass nil for a pattern fill.
;;;     layout  : nil or "Model" = model space; any other
;;;               name = that layout's paper-space block (the layout must exist).
;;;     Loops are classified by bounding-box nesting depth: even depth is appended
;;;     with AppendOuterLoop, odd depth with AppendInnerLoop (all outer loops first).
;;;     Handles must not overlap or touch. Returns the new HATCH ename, or nil on
;;;     failure (the half-built hatch and a layer created by this call are deleted;
;;;     a missing layout is checked first). This thin wrapper does not duplicate the
;;;     worker's full polygon topology/type checks: it relies on AutoCAD Evaluate
;;;     for overlap/closure validation and rejects the resulting half-built hatch.
;;;     AutoLISP has no optional arguments: pass nil for every optional value you
;;;     do not need, in the order (handles pattern scale angle layer color solid layout).
;;;
;;; Every function prints a diagnostic with (princ) and returns nil for rejected
;;; arguments; nothing is written to the drawing for those rejections.

(defun dsh-priv:active-space (doc)
  (if (= 1 (getvar "TILEMODE"))
    (vla-get-ModelSpace doc)
    (vla-get-PaperSpace doc)))

(defun dsh-priv:valid-point-p (p)
  (and (listp p) (= (length p) 2) (numberp (car p)) (numberp (cadr p))))

(defun dsh-priv:string-p (value)
  (= (type value) 'STR))

(defun dsh-priv:any-null (items / found)
  (setq found nil)
  (foreach item items
    (if (null item) (setq found T)))
  found)

(defun dsh-priv:valid-points-p (points minimum / ok)
  (setq ok (and (listp points) (>= (length points) minimum)))
  (if ok
    (progn
      (foreach p points
        (if (not (dsh-priv:valid-point-p p)) (setq ok nil)))
      ok)
    nil))

;;; ---------------------------------------------------------------- dsh:solid
(defun dsh:solid (points / doc space p0 p1 p2 p3 ent)
  (if (not (and (listp points) (= (length points) 4) (dsh-priv:valid-points-p points 4)))
    (progn (princ "\ndsh:solid: points must be four (x y) points") nil)
    (progn
      (setq p0 (nth 0 points) p1 (nth 1 points) p2 (nth 2 points) p3 (nth 3 points))
      (setq doc (vla-get-activedocument (vlax-get-acad-object)))
      (setq space (dsh-priv:active-space doc))
      ;; AddSolid: Point3 is the corner diagonally opposite Point2, so the boundary
      ;; order p0,p1,p2,p3 is passed as p0,p1,p3,p2.
      (setq ent (vl-catch-all-apply 'vla-AddSolid
                  (list space
                        (vlax-3d-point (float (car p0)) (float (cadr p0)) 0.0)
                        (vlax-3d-point (float (car p1)) (float (cadr p1)) 0.0)
                        (vlax-3d-point (float (car p3)) (float (cadr p3)) 0.0)
                        (vlax-3d-point (float (car p2)) (float (cadr p2)) 0.0))))
      (if (vl-catch-all-error-p ent)
        (progn (princ (strcat "\ndsh:solid: " (vl-catch-all-error-message ent))) nil)
        (vlax-vla-object->ename ent)))))

;;; --------------------------------------------------------------- dsh:donut
(defun dsh:donut (center innerDiameter outerDiameter / doc space ri ro rm width sa pl ok)
  (if (not (and (dsh-priv:valid-point-p center)
                (numberp innerDiameter) (numberp outerDiameter)
                (> innerDiameter 0.0) (> outerDiameter innerDiameter)))
    (progn (princ "\ndsh:donut: center must be (x y) and 0 < innerDiameter < outerDiameter") nil)
    (progn
      (setq ri (/ (float innerDiameter) 2.0)
            ro (/ (float outerDiameter) 2.0)
            rm (/ (+ ri ro) 2.0)
            width (- ro ri))
      (setq sa (vlax-make-safearray vlax-vbDouble '(0 . 3)))
      (vlax-safearray-fill sa (list (- (float (car center)) rm) (float (cadr center))
                                    (+ (float (car center)) rm) (float (cadr center))))
      (setq doc (vla-get-activedocument (vlax-get-acad-object)))
      (setq space (dsh-priv:active-space doc))
      (setq pl (vl-catch-all-apply 'vla-AddLightWeightPolyline (list space (vlax-make-variant sa))))
      (if (vl-catch-all-error-p pl)
        (progn (princ (strcat "\ndsh:donut: " (vl-catch-all-error-message pl))) nil)
        (progn
          (setq ok T)
          (if (vl-catch-all-error-p (vl-catch-all-apply 'vla-put-Closed (list pl :vlax-true))) (setq ok nil))
          (if (vl-catch-all-error-p (vl-catch-all-apply 'vla-SetBulge (list pl 0 1.0))) (setq ok nil))
          (if (vl-catch-all-error-p (vl-catch-all-apply 'vla-SetBulge (list pl 1 1.0))) (setq ok nil))
          (if (vl-catch-all-error-p (vl-catch-all-apply 'vla-put-ConstantWidth (list pl width))) (setq ok nil))
          (if ok
            (vlax-vla-object->ename pl)
            (progn (vl-catch-all-apply 'vla-delete (list pl))
                   (princ "\ndsh:donut: could not configure the polyline; removed")
                   nil)))))))

;;; -------------------------------------------------------------- leader help
(defun dsh-priv:leader-fix (leader newpoints strip / ed i out item r result)
  (setq ed (entget (vlax-vla-object->ename leader)) i 0 out nil)
  (foreach item ed
    (cond
      ((= (car item) 10)
       (setq out (cons (cons 10 (nth i newpoints)) out) i (1+ i)))
      ((and strip (= (car item) 340)) nil)
      ((and strip (= (car item) 73)) (setq out (cons (cons 73 3) out)))
      ((and strip (= (car item) 40)) (setq out (cons (cons 40 0.0) out)))
      ((and strip (= (car item) 41)) (setq out (cons (cons 41 0.0) out)))
      (T (setq out (cons item out)))))
  (setq r (vl-catch-all-apply 'entmod (list (reverse out))))
  (setq result (and (not (vl-catch-all-error-p r)) r))
  (if result
    (progn (vl-catch-all-apply 'entupd (list (vlax-vla-object->ename leader))) T)
    nil))

(defun dsh-priv:leader-flat (points / flat)
  (setq flat nil)
  (foreach p points
    (setq flat (append flat (list (float (car p)) (float (cadr p)) 0.0))))
  flat)

(defun dsh-priv:leader-new-points (points / out)
  (setq out nil)
  (foreach p points
    (setq out (cons (list (float (car p)) (float (cadr p)) 0.0) out)))
  (reverse out))

;;; -------------------------------------------------------------- dsh:leader
(defun dsh:leader (points text / doc space sa flat newpoints lastPoint mt leader ok)
  (if (not (dsh-priv:valid-points-p points 2))
    (progn (princ "\ndsh:leader: points must be a list of at least two (x y) points") nil)
  (if (and (not (null text)) (not (dsh-priv:string-p text)))
    (progn (princ "\ndsh:leader: text must be a string or nil") nil)
      (if (and (dsh-priv:string-p text) (= (strlen text) 0))
        (progn (princ "\ndsh:leader: text must not be an empty string") nil)
        (progn
          (setq doc (vla-get-activedocument (vlax-get-acad-object)))
          (setq space (dsh-priv:active-space doc))
          (setq flat (dsh-priv:leader-flat points))
          (setq newpoints (dsh-priv:leader-new-points points))
          (setq lastPoint (nth (1- (length points)) points))
          (setq sa (vlax-make-safearray vlax-vbDouble (cons 0 (1- (length flat)))))
          (vlax-safearray-fill sa flat)
          (setq mt (vl-catch-all-apply 'vla-AddMText
                     (list space (vlax-3d-point (float (car lastPoint)) (float (cadr lastPoint)) 0.0)
                           40.0 (if (dsh-priv:string-p text) text "dsh-leader-no-annotation"))))
          (if (vl-catch-all-error-p mt)
            (progn (princ (strcat "\ndsh:leader: " (vl-catch-all-error-message mt))) nil)
            (progn
              (setq leader (vl-catch-all-apply 'vla-AddLeader
                             (list space (vlax-make-variant sa) mt 3)))
              (if (vl-catch-all-error-p leader)
                (progn
                  (vl-catch-all-apply 'vla-delete (list mt))
                  (princ (strcat "\ndsh:leader: " (vl-catch-all-error-message leader)))
                  nil)
                (progn
                  (if (null text) (vl-catch-all-apply 'vla-delete (list mt)))
                  (setq ok (dsh-priv:leader-fix leader newpoints (null text)))
                  (if ok
                    (vlax-vla-object->ename leader)
                    (progn
                      (vl-catch-all-apply 'vla-delete (list leader))
                      (if (not (null text)) (vl-catch-all-apply 'vla-delete (list mt)))
                      (princ "\ndsh:leader: could not restore the leader vertices; removed")
                      nil)))))))))))

;;; --------------------------------------------------------------- hatch help
(defun dsh-priv:hatch-handle (item / typ)
  (cond
    ((dsh-priv:string-p item) item)
    ((= (type item) 'ENAME) (cdr (assoc 5 (entget item))))
    ((= (type item) 'VLA-OBJECT) (vla-get-Handle item))
    (T nil)))

(defun dsh-priv:hatch-handles (handles / out one)
  (setq out nil)
  (cond
    ((dsh-priv:string-p handles) (setq out (list handles)))
    ((= (type handles) 'ENAME) (setq out (list (dsh-priv:hatch-handle handles))))
    ((= (type handles) 'VLA-OBJECT) (setq out (list (dsh-priv:hatch-handle handles))))
    ((listp handles)
     (foreach one handles (setq out (cons (dsh-priv:hatch-handle one) out)))
     (setq out (reverse out)))
    (T (setq out nil)))
  (if (and out (dsh-priv:any-null out)) nil out))

(defun dsh-priv:hatch-bbox (obj / bb mn mx p q)
  (setq bb (vl-catch-all-apply 'vla-GetBoundingBox (list obj 'mn 'mx)))
  (if (vl-catch-all-error-p bb)
    nil
    (progn
      (setq p (vlax-safearray->list mn) q (vlax-safearray->list mx))
      (list (float (car p)) (float (cadr p)) (float (car q)) (float (cadr q))))))

(defun dsh-priv:hatch-box-in-p (inner outer / ok)
  (setq ok (and (<= (nth 0 outer) (nth 0 inner)) (<= (nth 1 outer) (nth 1 inner))
                (>= (nth 2 outer) (nth 2 inner)) (>= (nth 3 outer) (nth 3 inner))))
  (if ok
    (not (and (equal (nth 0 outer) (nth 0 inner) 1e-9) (equal (nth 1 outer) (nth 1 inner) 1e-9)
              (equal (nth 2 outer) (nth 2 inner) 1e-9) (equal (nth 3 outer) (nth 3 inner) 1e-9)))
    nil))

(defun dsh-priv:hatch-depth (boxes index total / d j)
  (setq d 0 j 0)
  (while (< j total)
    (if (and (/= j index) (dsh-priv:hatch-box-in-p (nth index boxes) (nth j boxes)))
      (setq d (1+ d)))
    (setq j (1+ j)))
  d)

;;; --------------------------------------------------------------- dsh:hatch
(defun dsh:hatch (handles pattern scale angle layer color solid layout / doc space blk names n objs boxes i depth hatch patternName ok arr obj nm layerObj newLayer)
  (setq names (dsh-priv:hatch-handles handles))
  (cond
    ((null names) (princ "\ndsh:hatch: handles must be a handle string or a list of handles/enames/VLA objects") nil)
    ((not (and (dsh-priv:string-p pattern) (> (strlen pattern) 0))) (princ "\ndsh:hatch: pattern must be a non-empty string") nil)
    ((not (and (numberp scale) (> scale 0.0))) (princ "\ndsh:hatch: scale must be a positive number") nil)
    ((and (not (null color)) (not (numberp color))) (princ "\ndsh:hatch: color must be a number or nil") nil)
    (T
     (setq angle (if (numberp angle) (float angle) 0.0))
     (setq layer (if (and (dsh-priv:string-p layer) (> (strlen layer) 0)) layer "HATCH"))
     (setq doc (vla-get-activedocument (vlax-get-acad-object)))
     (setq space nil)
     (cond
       ((or (null layout) (and (dsh-priv:string-p layout) (= (strcase layout) "MODEL")))
        (setq space (vla-get-ModelSpace doc)))
       ((dsh-priv:string-p layout)
        (setq blk (vl-catch-all-apply 'vla-Item (list (vla-get-Layouts doc) layout)))
        (if (not (vl-catch-all-error-p blk)) (setq space (vla-get-Block blk))))
       (T (setq space nil)))
     (if (null space)
       (progn (princ "\ndsh:hatch: layout not found (use nil or \"Model\" for model space, or an existing layout name)") nil)
       (progn
         ;; resolve every handle first: a bad handle must not create anything
         (setq objs nil ok T)
         (foreach nm names
           (setq obj (vl-catch-all-apply 'vla-HandleToObject (list doc nm)))
           (if (or (vl-catch-all-error-p obj) (null obj)) (setq ok nil) (setq objs (cons obj objs))))
         (if (not ok)
           (progn (princ "\ndsh:hatch: one of the handles does not exist in this drawing") nil)
           (progn
             (setq objs (reverse objs))
             (setq boxes nil)
             (foreach obj objs
               (setq boxes (cons (dsh-priv:hatch-bbox obj) boxes)))
             (setq boxes (reverse boxes))
             (if (dsh-priv:any-null boxes)
               (progn (princ "\ndsh:hatch: could not read the bounding box of a boundary entity") nil)
               (progn
                 (setq patternName (if solid "SOLID" pattern))
                 (setq hatch (vl-catch-all-apply 'vla-AddHatch (list space 1 patternName :vlax-true)))
                 (if (vl-catch-all-error-p hatch)
                   (progn (princ (strcat "\ndsh:hatch: " (vl-catch-all-error-message hatch))) nil)
                   (progn
                     (setq ok T layerObj nil newLayer nil)
                     (if (not (tblsearch "LAYER" layer))
                       (progn
                         (setq layerObj (vl-catch-all-apply 'vla-Add (list (vla-get-Layers doc) layer)))
                         (if (vl-catch-all-error-p layerObj)
                           (setq ok nil)
                           (setq newLayer T))))
                     (if (vl-catch-all-error-p (vl-catch-all-apply 'vla-put-Layer (list hatch layer))) (setq ok nil))
                     (if (vl-catch-all-error-p (vl-catch-all-apply 'vla-put-PatternScale (list hatch (float scale)))) (setq ok nil))
                     (if (vl-catch-all-error-p (vl-catch-all-apply 'vla-put-PatternAngle (list hatch (* pi (/ angle 180.0))))) (setq ok nil))
                     (if (and (numberp color) (> color 0))
                       (if (vl-catch-all-error-p (vl-catch-all-apply 'vla-put-Color (list hatch (fix color)))) (setq ok nil)))
                     (setq n (length objs))
                     ;; append outer loops first (even bounding-box nesting depth)
                     (setq i 0)
                     (while (< i n)
                       (setq depth (dsh-priv:hatch-depth boxes i n))
                       (if (= 0 (rem depth 2))
                         (progn
                           (setq arr (vlax-make-safearray vlax-vbObject '(0 . 0)))
                           (vlax-safearray-put-element arr 0 (nth i objs))
                           (if (vl-catch-all-error-p (vl-catch-all-apply 'vla-AppendOuterLoop (list hatch (vlax-make-variant arr)))) (setq ok nil))))
                       (setq i (1+ i)))
                     ;; then inner loops (odd bounding-box nesting depth)
                     (setq i 0)
                     (while (< i n)
                       (setq depth (dsh-priv:hatch-depth boxes i n))
                       (if (= 1 (rem depth 2))
                         (progn
                           (setq arr (vlax-make-safearray vlax-vbObject '(0 . 0)))
                           (vlax-safearray-put-element arr 0 (nth i objs))
                           (if (vl-catch-all-error-p (vl-catch-all-apply 'vla-AppendInnerLoop (list hatch (vlax-make-variant arr)))) (setq ok nil))))
                       (setq i (1+ i)))
                     (if ok
                       (if (vl-catch-all-error-p (vl-catch-all-apply 'vla-Evaluate (list hatch))) (setq ok nil)))
                     (if (and ok (<= (vla-get-Area hatch) 0.0)) (setq ok nil))
                     (if ok
                       (vlax-vla-object->ename hatch)
                       (progn
                         (vl-catch-all-apply 'vla-delete (list hatch))
                         (if (and newLayer layerObj (not (vl-catch-all-error-p layerObj)))
                           (vl-catch-all-apply 'vla-delete (list layerObj)))
                         (princ "\ndsh:hatch: could not create the hatch from these boundaries; removed")
                         nil)))))))))))))

(princ "\ndsh-primitives loaded: dsh:solid dsh:donut dsh:leader dsh:hatch")
(princ)
