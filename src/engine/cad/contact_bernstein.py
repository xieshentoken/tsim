"""Exact rational Bernstein enclosures of the persisted binary64 CAD model.

No point sample is used as a sign/area certificate. Homogeneous B-spline values
are converted on knot spans by exact Fraction collocation. Convex hull bounds,
Jacobian principal minors, and rectangle-edge bounds cover each complete span.
"""
from fractions import Fraction as Q
from functools import lru_cache
from bisect import bisect_right
from math import comb, nextafter, inf


def rational(value):
    return value if isinstance(value, Q) else Q.from_float(float(value))


def outward(value, upper=False):
    result = float(value)
    if (Q.from_float(result) < value) if upper else (Q.from_float(result) > value):
        result = nextafter(result, inf if upper else -inf)
    return result


@lru_cache(maxsize=16)
def inverse_bernstein(degree):
    if not 0 <= degree <= 8:
        raise ValueError("The exact graph certificate supports CAD degrees up to eight")
    n = degree+1
    rows = []
    for i in range(n):
        t = Q(i, degree) if degree else Q(0)
        rows.append([Q(comb(degree,j))*t**j*(1-t)**(degree-j) for j in range(n)]+[Q(i==j) for j in range(n)])
    for col in range(n):
        pivot = next(i for i in range(col,n) if rows[i][col])
        rows[col],rows[pivot] = rows[pivot],rows[col]
        scale = rows[col][col]
        rows[col] = [v/scale for v in rows[col]]
        for i in range(n):
            if i != col:
                scale = rows[i][col]
                rows[i] = [a-scale*b for a,b in zip(rows[i],rows[col])]
    return tuple(tuple(row[n:]) for row in rows)


def active_basis(knots, degree, count, parameter):
    parameter = rational(parameter)
    if not knots[degree] <= parameter <= knots[count]:
        raise ValueError("The graph rectangle leaves the persisted B-spline support")
    span = min(bisect_right(knots,parameter)-1,count-1)
    values = [Q(1)]+[Q(0)]*degree
    for order in range(1,degree+1):
        carry = Q(0)
        for j in range(order):
            left=parameter-knots[span-order+j+1]
            right=knots[span+j+1]-parameter
            term=values[j]/(left+right) if left+right else Q(0)
            values[j]=carry+right*term
            carry=left*term
        values[order]=carry
    return tuple((span-degree+j,value) for j,value in enumerate(values) if value)


class RationalSurface:
    def __init__(self,surface):
        if surface.IsUPeriodic() or surface.IsVPeriodic():
            raise ValueError("A periodic source chart needs a separately certified seam decomposition")
        self.degree=surface.UDegree(),surface.VDegree()
        self.count=surface.NbUPoles(),surface.NbVPoles()
        self.knots=tuple(rational(surface.UKnot(i)) for i in range(1,surface.NbUKnots()+1) for _ in range(surface.UMultiplicity(i))),tuple(rational(surface.VKnot(i)) for i in range(1,surface.NbVKnots()+1) for _ in range(surface.VMultiplicity(i)))
        self.poles=[]
        for i in range(1,self.count[0]+1):
            row=[]
            for j in range(1,self.count[1]+1):
                w=rational(surface.Weight(i,j))
                if w<=0:raise ValueError("Positive CAD rational weights are required")
                row.append(tuple(rational(v)*w for v in surface.Pole(i,j).Coord())+(w,))
            self.poles.append(row)
        for direction in range(2):
            lo,hi=self.knots[direction][self.degree[direction]],self.knots[direction][self.count[direction]]
            if any(self.knots[direction].count(k)>self.degree[direction] for k in set(self.knots[direction]) if lo<k<hi):
                raise ValueError("A discontinuous B-spline support cannot form one graph chart")

    def value(self,u,v):
        a=active_basis(self.knots[0],self.degree[0],self.count[0],u)
        b=active_basis(self.knots[1],self.degree[1],self.count[1],v)
        return tuple(sum(x*y*self.poles[i][j][c] for i,x in a for j,y in b) for c in range(4))

    def derivatives(self,u,v):
        u,v=map(rational,(u,v));active=[dict(active_basis(self.knots[d],self.degree[d],self.count[d],t)) for d,t in enumerate((u,v))]
        partial=[]
        for d,t in enumerate((u,v)):
            p=self.degree[d];lower=dict(active_basis(self.knots[d],p-1,self.count[d],t));terms={}
            for i in set(lower)|{i-1 for i in lower}:
                if not 0<=i<self.count[d]:continue
                a=self.knots[d][i+p]-self.knots[d][i];b=self.knots[d][i+p+1]-self.knots[d][i+1]
                terms[i]=p*((lower.get(i,Q(0))/a if a else 0)-(lower.get(i+1,Q(0))/b if b else 0))
            partial.append(terms)
        h=self.value(u,v);result=[]
        for d in range(2):
            axes=[partial[d] if k==d else active[k] for k in range(2)]
            dh=tuple(sum(x*y*self.poles[i][j][c] for i,x in axes[0].items() for j,y in axes[1].items()) for c in range(4))
            result.append(tuple((dh[c]*h[3]-h[c]*dh[3])/(h[3]*h[3]) for c in range(3)))
        return tuple(h[c]/h[3] for c in range(3)),tuple(result)

    def bezier(self,rect):
        u0,u1,v0,v1=map(rational,rect)
        us=sorted({u0,u1}|{k for k in self.knots[0] if u0<k<u1})
        vs=sorted({v0,v1}|{k for k in self.knots[1] if v0<k<v1})
        p,q=self.degree;U,V=inverse_bernstein(p),inverse_bernstein(q)
        for a,b in zip(us,us[1:]):
            for c,d in zip(vs,vs[1:]):
                values=[[self.value(a+(b-a)*Q(i,p) if p else a,c+(d-c)*Q(j,q) if q else c) for j in range(q+1)] for i in range(p+1)]
                controls=[[tuple(sum(U[i][k]*V[j][l]*values[k][l][axis] for k in range(p+1) for l in range(q+1)) for axis in range(4)) for j in range(q+1)] for i in range(p+1)]
                if any(pole[3]<=0 for row in controls for pole in row):raise ValueError("A homogeneous chart denominator is not positive")
                yield (a,b,c,d),controls


def component(controls,axis):
    return [[p[axis] for p in row] for row in controls]


def derivative(values,axis):
    p,q=len(values)-1,len(values[0])-1
    if axis==0:return [[p*(values[i+1][j]-values[i][j]) for j in range(q+1)] for i in range(p)]
    return [[q*(values[i][j+1]-values[i][j]) for j in range(q)] for i in range(p+1)]


def multiply(a,b):
    p,q=len(a)-1,len(a[0])-1;r,s=len(b)-1,len(b[0])-1
    result=[[Q(0) for _ in range(q+s+1)] for _ in range(p+r+1)]
    for i in range(p+1):
        for j in range(q+1):
            for k in range(r+1):
                for l in range(s+1):
                    result[i+k][j+l]+=a[i][j]*b[k][l]*Q(comb(p,i)*comb(r,k),comb(p+r,i+k))*Q(comb(q,j)*comb(s,l),comb(q+s,j+l))
    return result


def subtract(a,b):
    return [[x-y for x,y in zip(a_row,b_row)] for a_row,b_row in zip(a,b)]


def rational_derivative(controls,component_axis,param_axis):
    values,weights=component(controls,component_axis),component(controls,3)
    weight=weights[0][0]
    if all(w==weight for row in weights for w in row):
        return [[v*weight for v in row] for row in derivative(values,param_axis)]
    return subtract(multiply(derivative(values,param_axis),weights),multiply(values,derivative(weights,param_axis)))


def minimum(values):return min(v for row in values for v in row)


def projected_graph_bounds(surface,rect,origin,slopes,permutation=(0,1),flips=(False,False),coordinate_rows=None,certify_jacobian=True):
    """Bounds in Cartesian (Y,Z), with X minus one common affine tangent plane.

    Positive two diagonal Jacobian numerators and determinant certify a
    P-matrix over the full chart (Gale-Nikaido, 1965). Opposite edge bounds
    establish complete rectangle coverage by the Poincare-Miranda theorem.
    """
    rect=tuple(map(rational,rect));origin=tuple(map(rational,origin));slopes=tuple(map(rational,slopes))
    non_c1=False
    for axis in range(2):
        low,high=rect[axis*2:axis*2+2]
        if any(surface.knots[axis].count(k)>=surface.degree[axis] for k in set(surface.knots[axis]) if low<k<high):
            non_c1=True
    heights=[];edges=[[],[],[],[]];jacobian=[];strong_bounds=[];patches=0
    for bounds,raw in surface.bezier(rect):
        controls=[]
        for row in raw:
            if coordinate_rows is None:
                controls.append([(p[0]-origin[0]*p[3]-slopes[0]*(p[1]-origin[1]*p[3])-slopes[1]*(p[2]-origin[2]*p[3]),p[1]-origin[1]*p[3],p[2]-origin[2]*p[3],p[3]) for p in row])
            else:
                controls.append([tuple(sum(a*b for a,b in zip(axis,p)) for axis in coordinate_rows)+(p[3],) for p in row])
        limits=[bounds[:2],bounds[2:]];full=[rect[:2],rect[2:]]
        if permutation==(1,0):controls=[list(row) for row in zip(*controls)];limits.reverse();full.reverse()
        if flips[0]:controls=list(reversed(controls));limits[0]=tuple(reversed(limits[0]));full[0]=tuple(reversed(full[0]))
        if flips[1]:controls=[list(reversed(row)) for row in controls];limits[1]=tuple(reversed(limits[1]));full[1]=tuple(reversed(full[1]))
        if certify_jacobian:
            yu,yv=rational_derivative(controls,1,0),rational_derivative(controls,1,1)
            zu,zv=rational_derivative(controls,2,0),rational_derivative(controls,2,1)
            det=subtract(multiply(yu,zv),multiply(yv,zu))
            mins=minimum(yu),minimum(zv),minimum(det)
            if min(mins)<=0:raise ValueError("The complete projected source Jacobian lacks a positive P-matrix certificate")
            jacobian.append(mins)
            if non_c1:
                # A shared positive symmetric-part enclosure also proves global
                # injectivity across C0 knot lines: integrate d.F along each
                # straight parameter segment. Finite continuous knot pieces
                # are Lipschitz, so the positive bound holds almost everywhere.
                weights=[p[3] for row in controls for p in row];wlo,whi=min(weights)**2,max(weights)**2
                def interval(values,width):
                    values=[v for row in values for v in row];lo,hi=min(values),max(values);width=abs(width)
                    return lo/(wlo if lo<0 else whi)/width,hi/(wlo if hi>0 else whi)/width
                strong_bounds.append([interval(values,limits[direction][1]-limits[direction][0]) for values,direction in ((yu,0),(yv,1),(zu,0),(zv,1))])
        patches+=1
        heights.extend(p[0]/p[3] for row in controls for p in row)
        if limits[0][0]==full[0][0]:edges[0].extend(p[1]/p[3] for p in controls[0])
        if limits[0][1]==full[0][1]:edges[1].extend(p[1]/p[3] for p in controls[-1])
        if limits[1][0]==full[1][0]:edges[2].extend(row[0][2]/row[0][3] for row in controls)
        if limits[1][1]==full[1][1]:edges[3].extend(row[-1][2]/row[-1][3] for row in controls)
    if not all(edges):raise ValueError("The exact knot-span inventory does not cover all chart edges")
    strong=None
    if non_c1 and certify_jacobian:
        first=min(r[0][0] for r in strong_bounds);second=min(r[3][0] for r in strong_bounds)
        off=max(abs((r[1][0]+r[2][0])/2) for r in strong_bounds)
        off=max(off,max(abs((r[1][1]+r[2][1])/2) for r in strong_bounds))
        determinant=first*second-off*off
        if min(first,second,determinant)<=0:raise ValueError('A non-C1 native knot lacks a complete strong-monotonicity certificate; explicit seam partition remains required')
        strong=(first,second,determinant)
    return {'height':(min(heights),max(heights)),'edges':(max(edges[0]),min(edges[1]),max(edges[2]),min(edges[3])),'patches':patches,'jacobianMinima':tuple(min(row[i] for row in jacobian) for i in range(3)) if jacobian else None,'nonC1StrongMonotonicityMinima':strong}
